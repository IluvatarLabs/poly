// The chat composer: above the input sit the live task list, switch-brief banner, limit notice, restore bar, full-access
// banner, folder-trust prompt, queued follow-ups, and edit banner. The input supports per-chat drafts (preserving
// attached images), prompt history via ↑/↓, rich markdown editing (`final-compose/rich.js`), attachments/pastes/drops,
// and unified caret completion (`@` files/folders/chats/models/skills/plugins/MCP servers, `/` CLI and app commands,
// `$` Codex skills, `#`/`!` issue and PR references).
// Below the input sit the toolbar controls (`+`, model/agent picker, effort/speed selector, ACP selectors, permissions
// menu of the agent's own modes with Codex's Plan chip, context-window pie gauge, plan-usage ring/popup or session cost, dictation button,
// and Send/Stop) and the footer bar (Local/Worktree selector, branch switcher/creator, Remote Control status).
// Selections persist via `Selection` (`src/contract.ts`); new chats start from Settings' "New chats start with" and
// default to Local unless Worktree is explicitly chosen. While a turn runs, Return and Tab steer or queue follow-ups
// according to Settings' "Follow-up behavior", and ↑ recalls pending follow-ups in Claude chats. Exposes
// `poly.worktree.mode` and `.options`.
import { randomId, shell } from './core.js';
import { subagentName } from './final-frame/agents.js';
import { confirmFull, createPicker, effortWord } from './model-picker.js';
import * as usage from './usage.js';
import { treeDetail } from './projects.js';
import { agentMakers, makersOf } from './final-settings/provider-catalogue.js';
import {
  AGENT_MODES, CHOICE_WORD, CLI_SETTINGS, chosenWord, cliEntry, fullAccessConfirmed, getCliPermissions, isCliFull,
  modeRow, nextMode, onCliPermissions, ownPlanPicked, permissionItems, planIsMode, profileId, reportedWord,
} from './final-compose/permissions.js';

export { AGENT_MODES, chosenWord, cliEntry, modeRow, nextMode, ownPlanPicked, permissionItems, reportedWord };

// Agent task list (Claude TodoWrite/task tools, Codex plan updates, Antigravity `update_steps`, ACP `plan`: `PlanStep`),
// rendered above the composer while live (`createTaskList`) and inside the turn's fold once finished (`conversation.js`,
// `tasksLine`). Each step shows a checkmark with strikethrough when complete, a turning arc while in progress, or an
// empty circle when pending.
export function taskSteps(make, svg, steps) {
  return steps.map(step => {
    const item = make('li', `plan-step ${step.status}`);
    const mark = make('span', 'plan-mark');
    if (step.status === 'done') mark.append(svg('check'));
    item.append(mark, make('span', 'plan-text', step.text));
    if (step.status === 'active') item.setAttribute('aria-current', 'step');
    return item;
  });
}
export const taskCount = steps => `${steps.filter(step => step.status === 'done').length} of ${steps.length}`;
// The live list over the box, for the chat and for a side chat alike (`final-conversation/side.js`): one line, "Tasks",
// how many are done of how many, and the step under way (Zed's collapsed plan names its "Current:" step and T3 Code's row
// reads "Tasks {done}/{total} · {current}", `session-logic.ts`); a click opens every step under it. Shown while the
// chat's `plan` is (`ChatState.plan`: the running turn's, or a stopped turn's, until all is done); a new turn shuts it.
export function createTaskList(view) {
  const { make, button, svg } = view;
  const node = make('section', 'chat-plan');
  node.setAttribute('aria-label', 'Tasks');
  const list = make('ol', 'plan-list');
  const toggle = button('plan-summary', '', () => {
    list.hidden = !list.hidden;
    toggle.setAttribute('aria-expanded', String(!list.hidden));
  });
  const count = make('span', 'plan-count');
  const current = make('span', 'plan-current');
  toggle.append(svg('list'), make('span', 'plan-title', 'Tasks'), count, current, svg('chevron-down'));
  toggle.setAttribute('aria-expanded', 'false');
  list.hidden = true;
  node.append(toggle, list);
  node.hidden = true;
  let key = null;
  let scope = null;
  function draw() {
    const chat = view.chat();
    const steps = chat?.plan || [];
    node.hidden = !steps.length;
    if (!steps.length) { key = null; scope = null; return; }
    const held = chat.status !== 'running' && Boolean(chat.last) && chat.last.status !== 'completed';
    const runs = chat.status === 'running';
    const now = `${chat.id}:${chat.turn?.id || chat.last?.turn || ''}`;
    const next = JSON.stringify([now, steps, held, runs]);
    if (next === key) return;
    const newRun = now !== scope;
    key = next;
    scope = now;
    const done = steps.filter(step => step.status === 'done').length;
    const step = steps.find(item => item.status === 'active') || steps.find(item => item.status === 'pending');
    const complete = done === steps.length;
    const phase = complete ? 'Complete' : held ? 'Stopped at' : step?.status === 'active' ? 'In progress' : 'Up next';
    node.dataset.held = String(held);
    node.dataset.running = String(runs);
    count.textContent = taskCount(steps);
    const words = complete ? 'All done' : step?.text || '';
    current.textContent = words;
    current.title = words;
    toggle.setAttribute('aria-label', `Tasks: ${done} of ${steps.length} done. ${phase}: ${words}. Show every step.`);
    list.replaceChildren(...taskSteps(make, svg, steps));
    if (newRun) { list.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
  }
  return { node, draw };
}
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|heic|tiff?)$/i;
export const baseName = path => String(path).replace(/\/+$/, '').split('/').pop();
// Wrap paths containing whitespace or delimiters that break plain-text/Markdown parsing in inline code backticks so
// every CLI agent and the conversation renderer treat the whole path as one unambiguous token. Bare root-level
// relative names with whitespace get `./` so inline-code linkification recognizes them as paths rather than commands.
export function quotePathForPrompt(path) {
  let value = String(path || '');
  if (!/[\s()[\]<>]/.test(value)) return value;
  if (/\s/.test(value) && !value.includes('/') && !value.startsWith('~')) value = `./${value}`;
  const longest = Math.max(0, ...(value.match(/`+/g) || []).map(run => run.length));
  const ticks = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') || (value.startsWith(' ') && value.endsWith(' ')) ? ' ' : '';
  return `${ticks}${pad}${value}${pad}${ticks}`;
}
// Active send shortcut from Settings › General (`send-shortcut`: Enter, ⌘ Enter on multiline, or ⌘ Enter always),
// used for hints and screen-reader labels.
const SEND_HINT = {
  enter: 'Enter to send, Shift and Enter for a new line.',
  'cmd-multiline': 'Enter to send; once the message has a line break, Enter for a new line and Command and Enter to send. Shift and Enter for a new line.',
  cmd: 'Command and Enter to send, Enter for a new line.',
};
// Compact token count formatting matching the CLIs (e.g. 48k, 1.2M), and a cost in its currency (`usage.js`).
const short = n => usage.shortCount(n);
const money = cost => usage.money(cost);
export const bare = name => String(name || '').replace(/^\//, '');
// Notice shown when pending follow-up messages are restored back into the composer.
export const wentBack = count => (count === 1 ? 'Your waiting message went back into the box.' : `${count} waiting messages went back into the box.`);
// Settings' "Follow-up behavior" (`follow-up`): while a turn runs, Return either steers it (default) or queues for
// after it, and Tab performs the opposite action once.
export const followUpMode = store => (store.get('follow-up', 'steer') === 'queue' ? 'queue' : 'steer');

// Remote Control icon (Lucide `smartphone`, matching `sidebar.js` `phoneIcon`), used in the composer footer and on
// messages sent from another device (`conversation.js`).
export function phoneIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('class', 'icon icon-phone');
  icon.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of [['rect', { x: 7, y: 2, width: 10, height: 20, rx: 2 }], ['path', { d: 'M11 18h2' }]]) {
    const node = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries({ ...attrs, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' })) node.setAttribute(name, String(value));
    icon.append(node);
  }
  return icon;
}
// Context-window usage indicator in the composer toolbar (shared by main and side chats). Rendered as a static 16 px
// pie-slice gauge inside a faint ring (rather than an arc over a track, which resembles a loading spinner at low usage),
// turning amber at ≤25% remaining and red at ≤10%, with exact details in its tooltip. Displays each CLI's own reported
// figure directly (Codex remaining %, Claude used % inverted, ACP `used`/`size`), hiding itself when none is reported.
export function createContextRing({ make, isAcp }) {
  const ns = 'http://www.w3.org/2000/svg';
  const node = make('span', 'context-ring');
  node.setAttribute('role', 'img');
  node.tabIndex = 0;
  node.hidden = true;
  const gauge = document.createElementNS(ns, 'svg');
  gauge.setAttribute('class', 'context-gauge');
  gauge.setAttribute('viewBox', '0 0 16 16');
  gauge.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(ns, 'circle');
  for (const [name, value] of Object.entries({ class: 'context-track', cx: 8, cy: 8, r: 7 })) track.setAttribute(name, String(value));
  const used = document.createElementNS(ns, 'path');
  used.setAttribute('class', 'context-used');
  gauge.append(track, used);
  // The slice of a 5 px disc from twelve o'clock, clockwise, for the share used (0 to 1).
  const SLICE = 5;
  const slice = share => {
    if (share >= .995) return `M8 ${8 - SLICE}A${SLICE} ${SLICE} 0 1 1 7.99 ${8 - SLICE}Z`;
    const turn = share * 2 * Math.PI;
    const x = (8 + SLICE * Math.sin(turn)).toFixed(3);
    const y = (8 - SLICE * Math.cos(turn)).toFixed(3);
    return `M8 8L8 ${8 - SLICE}A${SLICE} ${SLICE} 0 ${share > .5 ? 1 : 0} 1 ${x} ${y}Z`;
  };
  node.append(gauge);
  // `chat`, the chat's state; `agent`, whose figure: the running turn's agent, else the one the box will send to.
  function draw(chat, agent) {
    const reading = (chat?.status === 'running' ? chat.turn?.context : null) || chat?.agents?.[agent]?.context || null;
    let left = null;
    const figures = reading && [typeof reading.used === 'number' && `${short(reading.used)} used`, typeof reading.window === 'number' && short(reading.window)].filter(Boolean).join(' / ');
    if (isAcp(agent) && typeof reading?.used === 'number' && typeof reading?.window === 'number' && reading.window > 0) {
      left = Math.max(0, Math.min(100, Math.round(100 - (reading.used / reading.window) * 100)));
    } else if (typeof reading?.percent === 'number' && (reading.sense === 'left' || reading.sense === 'used')) {
      left = Math.max(0, Math.min(100, Math.round(reading.sense === 'left' ? reading.percent : 100 - reading.percent)));
    }
    node.hidden = left === null;
    if (left === null) return;
    // Every agent's in the same words, as Codex's own: "45% context left (55k used / 258k)".
    const words = `${left}% context left${figures ? ` (${figures})` : ''}`;
    used.setAttribute('d', left >= 100 ? '' : slice((100 - left) / 100));
    node.dataset.level = left <= 10 ? 'critical' : left <= 25 ? 'low' : 'ok';
    if (node.title !== words) { node.title = words; node.setAttribute('aria-label', words); }
  }
  return { node, draw };
}

// Whether ⏎ (with or without ⌘) sends `text` under the active `send-shortcut` setting (Enter, ⌘ Enter on multiline, or
// ⌘ Enter always). Shared by the main composer and agent-session tabs.
export function sendsBy(store, text, command) {
  const mode = store.get('send-shortcut', 'enter');
  if (mode === 'cmd') return command;
  if (mode === 'cmd-multiline') return command || !String(text).includes('\n');
  return !command;
}
// Shared attachment intake for both the main composer (`createComposer`) and agent-session tabs
// (`final-conversation/side.js`): handles images and files via paste, drop, and `+`, Finder file paths, long pastes as
// chips, and files dragged from the Files pane as mentions. `view` supplies `{ fail, locate, chatPath }`; hooks connect
// the host composer's attachment list, DOM containers, draft saving, target chat/machine, agent, and disabled state.
const pageToken = new URLSearchParams(location.search).get('token');
// Progressive responsive collapsing for the composer toolbar (shared by main and side chats) so controls stay on a
// single row as long as possible without mid-word clipping: first drop secondary chip text (Codex's Plan label,
// " effort", agent name beside logo), then fold plan usage percentage into the ring, then collapse permissions to its
// icon, effort to level bars, and ellipsize the model name. Only below ~300 px hide the context ring, then dropdown
// chevrons, and finally wrap onto two rows as a last resort.
const FITS = (() => {
  const words = ['drop-chips', 'drop-effort-suffix', 'drop-agent'];
  const folded = [...words, 'drop-share', 'drop-permission', 'drop-effort'];
  return [[], ['drop-chips'], ['drop-chips', 'drop-effort-suffix'], words, [...words, 'drop-share'], [...words, 'drop-share', 'drop-permission'],
    folded, [...folded, 'squeeze'], [...folded, 'squeeze', 'drop-context'], [...folded, 'squeeze', 'drop-context', 'drop-chevrons'],
    [...folded, 'squeeze', 'drop-context', 'wrap']];
})();
const FIT_CLASSES = [...new Set(FITS.flat())];
export function fitBar(bar, controls) {
  if (!bar.isConnected || !bar.clientWidth) return;
  // One row: nothing past the controls' end. Two rows (`wrap`): nothing past the box's end, and no third row.
  const fits = () => {
    if (!bar.classList.contains('wrap')) return controls.scrollWidth <= controls.clientWidth;
    if (bar.scrollWidth > bar.clientWidth + 1) return false;
    const rows = [];
    for (const item of [...controls.children, ...[...bar.children].filter(node => node !== controls)]) {
      if (!item.offsetWidth) continue;
      const box = item.getBoundingClientRect();
      const middle = (box.top + box.bottom) / 2;
      if (!rows.some(row => Math.abs(row - middle) < 8)) rows.push(middle);
    }
    return rows.length <= 2;
  };
  for (const set of FITS) {
    bar.classList.remove(...FIT_CLASSES);
    if (set.length) bar.classList.add(...set);
    if (fits()) return;
  }
}

export function createIntake(view, { items, setItems, strip, form, dropHint, insert, saveDraft, drawAction, chatOf, remoteOf = () => null, agent, off = () => false, blocked = () => false }) {
  const { poly, make, button, svg, enc } = view;
  // ---- Images and files --------------------------------------------------------------------------------------------
  const readAsUrl = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  // An agent that takes no images (`AgentInfo.prompt.image` false, from its last `initialize`): an image is refused as it
  // comes, in the box, rather than by the agent after a send (`src/acp.ts`); null for any other.
  const imageless = () => {
    const id = agent?.();
    const info = (view.agents?.() || []).find(item => item.id === id);
    return info?.prompt?.image === false ? info : null;
  };
  const refuseImages = () => {
    const info = imageless();
    if (info) view.fail(`${info.name} doesn’t take images.`);
    return Boolean(info);
  };
  function addImages(list) {
    if (list.length && refuseImages()) return;
    for (const file of list) {
      readAsUrl(file).then(url => addImage({ name: file.name || 'image', type: file.type, url }),
        () => view.fail(`${file.name || 'The image'} can't be attached`));
    }
  }
  // An image in the box, as its bytes.
  function addImage(item) { items().push(item); drawAttachments(); drawAction(); }
  // A thumbnail from the image's bytes, the copy the engine keeps, or the app's own thumbnail of its path; a tile with its
  // name only where there is none of them.
  function drawAttachments() {
    strip.hidden = !items().length;
    strip.replaceChildren(...items().map(item => {
      const box = make('div', 'attachment');
      if (item.url) {
        const image = make('img');
        image.src = item.url;
        image.alt = item.name;
        const show = () => {
          const preview = make('img', 'attachment-preview-img');
          preview.src = item.url;
          preview.alt = item.name;
          const meta = make('p', 'attachment-preview-meta', item.path || item.name || '');
          const updateMeta = () => {
            if (!preview.naturalWidth || !preview.naturalHeight) return;
            const dims = `${preview.naturalWidth} × ${preview.naturalHeight}`;
            meta.textContent = item.path && item.path !== item.name ? `${dims} · ${item.path}` : dims;
          };
          preview.addEventListener('load', updateMeta);
          if (preview.complete) updateMeta();
          const body = make('div', 'attachment-preview');
          body.append(preview, meta);
          shell.dialog({ title: item.name || 'Image preview', body, submit: 'Done', cancel: null, className: 'dialog-wide' });
        };
        Object.assign(image, { tabIndex: 0, onclick: show, onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); show(); } } });
        image.setAttribute('role', 'button');
        image.setAttribute('aria-label', `Preview ${item.name || 'image'}`);
        box.append(image);
      } else if (typeof item.text === 'string') {
        // A long-paste chip renders like a file tile and opens its full text on click.
        const tile = make('span', 'attachment-name', item.name);
        const show = () => shell.dialog({ title: item.name, body: make('pre', 'dialog-scroll', item.text), submit: 'Done', cancel: null });
        Object.assign(tile, { tabIndex: 0, onclick: show, onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); show(); } } });
        tile.setAttribute('role', 'button');
        box.append(tile);
      } else box.append(make('span', 'attachment-name', item.name));
      box.title = item.path || item.name;
      const remove = button('attachment-remove', '', () => { setItems(items().filter(other => other !== item)); saveDraft(); drawAttachments(); drawAction(); });
      remove.append(svg('close'));
      remove.setAttribute('aria-label', `Remove ${item.name}`);
      box.append(remove);
      return box;
    }));
    saveDraft();
  }
  // Persist a local-path image through the engine (`POST …/images { path }`): immediately for an existing chat (so
  // thumbnails load from the stored copy and validation errors surface early), or upon first send for a new chat. For
  // remote-machine chats, the Mac reads the file and uploads its bytes.
  function keep(item) {
    const chatId = chatOf();
    if (!chatId) return;
    item.savedFor = chatId;
    item.saved = poly.post(view.chatPath(chatId, 'images'), { path: item.path }).then(({ file }) => {
      item.file = file;
      if (!item.url) item.url = poly.url(`${view.chatPath(chatId, 'images')}/${enc(file)}`);
      drawAttachments();
      return file;
    }, error => {
      item.refused = true;
      setItems(items().filter(other => other !== item));
      drawAttachments();
      drawAction();
      view.fail(error.message);
      throw error;
    });
    item.saved.catch(() => {});
  }
  // Paths dropped into the app or chosen via the native picker: blocked files are skipped with a notice; images attach
  // by path (using dropped bytes for thumbnails when available); other files/folders insert as paths (relative when
  // inside the chat's folder). For remote chats, local files upload first (`POST /api/connections/:id/upload` via `scp`
  // into `~/.poly/drops/`) and insert as their remote paths.
  async function takePaths(paths, dropped) {
    let refused = [];
    try { refused = (await poly.post('/api/files/refused', { paths })).refused || []; }
    catch (error) { view.fail(error); return; }
    if (refused.length) view.fail(`${refused.map(baseName).join(', ')} can't be attached`);
    const remote = remoteOf();
    const inserted = [];
    const onMac = [];
    const isImage = path => { const file = dropped.find(item => item.name === baseName(path)); return file ? file.type.startsWith('image/') : IMAGE_FILE.test(path); };
    const taken = paths.filter(item => !refused.includes(item));
    for (const path of taken.some(isImage) && refuseImages() ? taken.filter(item => !isImage(item)) : taken) {
      const file = dropped.find(item => item.name === baseName(path));
      if (!isImage(path)) {
        if (remote) { onMac.push(path); continue; }
        const where = view.locate(path);
        inserted.push(where.kind === 'exact' ? where.relative : path);
        continue;
      }
      const item = { name: baseName(path), path, url: '' };
      items().push(item);
      // Thumbnail source: dropped bytes first, native `poly.app.thumbnail` for unsaved chats, or the engine's kept copy.
      if (file) readAsUrl(file).then(url => { item.url = url; drawAttachments(); }, () => {});
      else if (!chatOf()) Promise.resolve(poly.app.thumbnail(path)).then(url => { if (url && !item.url) { item.url = url; drawAttachments(); } }, () => {});
      keep(item);
    }
    if (onMac.length) {
      try {
        const there = (await poly.post(`/api/connections/${enc(remote)}/upload`, { paths: onMac }))?.paths || [];
        inserted.push(...there);
      } catch (error) { view.fail(`${onMac.map(baseName).join(', ')} couldn't be copied to the chat's machine. ${error.message}`); }
    }
    drawAttachments();
    drawAction();
    if (inserted.length) insert(inserted.map(quotePathForPrompt).join(' '));
  }
  // Browser fallback where local file paths are unavailable: images attach by bytes, and other files stage to disk via
  // `POST /api/files/stage?name=` so their staged path can be inserted for the agent's tools. The Mac app provides real
  // paths directly and only hits this path when none is available.
  async function stage(file) {
    const headers = { 'X-Poly': '1', 'Content-Type': 'application/octet-stream' };
    if (pageToken) headers['X-Poly-Token'] = pageToken;
    const response = await fetch(`/api/files/stage?name=${enc(file.name || 'file')}`, { method: 'POST', headers, body: file });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || typeof answer.path !== 'string') throw new Error(typeof answer.error === 'string' ? answer.error : `${file.name || 'The file'} couldn't be attached.`);
    return answer.path;
  }
  async function takeFiles(dropped) {
    addImages(dropped.filter(file => file.type.startsWith('image/')));
    const others = dropped.filter(file => !file.type.startsWith('image/'));
    const paths = [];
    for (const file of others) {
      try { paths.push(await stage(file)); } catch (error) { view.fail(error.message); }
    }
    if (paths.length) takePaths(paths, others);
  }
  async function pickFiles() {
    if (off()) return;
    let paths = [];
    try {
      if (poly.app.ios && typeof window.polyIOS?.stageFiles === 'function') {
        const staged = await window.polyIOS.stageFiles();
        paths = Array.isArray(staged)
          ? staged.map(item => (typeof item === 'string' ? item : item?.path)).filter(p => typeof p === 'string' && p)
          : [];
      } else {
        paths = (await poly.app.pickFiles()) || [];
      }
    } catch (error) { view.fail(error); return; }
    if (paths.length) takePaths(paths, []);
  }
  function boxPaste(event) {
    const text = event.clipboardData?.getData('text/plain') || '';
    if (new TextEncoder().encode(text).byteLength >= 32 * 1024) {
      event.preventDefault();
      items().push({ name: 'Pasted text.txt', text });
      drawAttachments(); drawAction();
      return;
    }
    const pasted = [...(event.clipboardData?.files || [])];
    if (!pasted.length) return;
    // Files copied in Finder paste by their paths (`pastedPaths` from the pasteboard), while raw clipboard images paste
    // by their bytes.
    if (pasted.some(file => !file.type.startsWith('image/')) && poly.app.pastedPaths) {
      event.preventDefault();
      Promise.resolve(poly.app.pastedPaths()).then(paths => (paths?.length ? takePaths(paths, pasted) : takeFiles(pasted)), () => takeFiles(pasted));
      return;
    }
    const images = pasted.filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    if (!text) event.preventDefault();
    addImages(images);
  }
  // A file dragged from the Files pane (`application/x-poly-path`) inserts using the CLI's mention syntax (`@path` in
  // Claude, plain path elsewhere), relative to the chat's folder when inside it.
  const POLY_PATH = 'application/x-poly-path';
  const carriesFiles = event => [...(event.dataTransfer?.types || [])].some(type => type === 'Files' || type === POLY_PATH);
  const mentionOf = path => {
    if (agent() !== 'claude') return quotePathForPrompt(path);
    return /[\s()[\]<>]/.test(path) ? `@"${path}"` : `@${path}`;
  };
  function dragOver(event) {
    if (!carriesFiles(event) || blocked()) return;
    event.preventDefault();
    form.classList.add('dropping');
    dropHint.hidden = false;
  }
  function dragEnd() { form.classList.remove('dropping'); dropHint.hidden = true; }
  // Files dropped on the composer or anywhere in the chat area attach by native path; dropped text inserts natively.
  async function drop(event) {
    dragEnd();
    if (!carriesFiles(event) || blocked()) return;
    event.preventDefault();
    const own = event.dataTransfer.getData(POLY_PATH);
    if (own) {
      const where = view.locate(own);
      insert(mentionOf(where.kind === 'exact' ? where.relative : own));
      return;
    }
    const dropped = [...event.dataTransfer.files];
    let paths = [];
    try { paths = (await poly.app.droppedPaths()) || []; } catch { paths = []; }
    if (paths.length) takePaths(paths, dropped); else takeFiles(dropped);
  }
  // Upload each image to the engine: path-based images are validated server-side (file type, 20 MB cap); pasted or
  // browser-picked images upload directly by bytes.
  async function upload(chatId, items) {
    const names = [];
    for (const item of items) {
      if (item.saved && item.savedFor === chatId) { names.push(await item.saved); continue; }
      const body = item.path ? { path: item.path } : { name: item.name, type: item.type, data: item.url.slice(item.url.indexOf(',') + 1) };
      names.push((await poly.post(view.chatPath(chatId, 'images'), body)).file);
    }
    return names;
  }
  return { addImages, addImage, drawAttachments, keep, takePaths, takeFiles, pickFiles, boxPaste, mentionOf, carriesFiles, dragOver, dragEnd, drop, upload };
}

// Shared renderer for queued follow-up rows (used by both the main composer and agent-session tabs).
// `disabled`: a row action is in flight or the composer is locked; `steerable`: the running turn accepts mid-turn
// steering; `canSend`: the chat is idle so a queued item can start now (e.g. paused queue). When a running turn cannot
// be steered, omit the Steer button rather than showing a dead disabled control.
// Each 28 px row displays its first line (or image count) with Edit, Delete, and Steer / Send now / Retry controls;
// a paused queue shows a Resume header above the rows. The last row's Edit tooltip notes the ⇧← shortcut.
// When `interrupts` is true (an ACP turn that does not support mid-turn steering), user rows offer Send now
// (`…/follow-ups/:id/send-now`), cancelling the active generation without pausing the queue and sending the item next.
export function followUpRows(view, { list, paused, pausedReason = null, steerable, canSend = false, interrupts = false, disabled, resume, send, sendNow = null, edit, remove, side = null }) {
  const { make, button, svg } = view;
  if (!list.length) return [];
  const tool = (icon, label, run, tip = label) => {
    const node = button('icon-btn', '', run);
    node.append(svg(icon));
    node.title = tip;
    node.setAttribute('aria-label', label);
    node.disabled = disabled;
    return node;
  };
  const rows = [];
  // Paused queue header with a ghost Resume button aligned over the row action column.
  if (paused) {
    const going = button('follow-up-resume', '', resume);
    going.append(svg('play'), make('span', '', 'Resume'));
    going.disabled = disabled;
    const row = make('div', 'follow-up-row follow-up-paused');
    const pausedText = pausedReason === 'restart' ? 'Queue paused after restart' : 'Queue paused because you interrupted';
    row.append(make('span', 'follow-up-text', pausedText), going);
    rows.push(row);
  }
  const lastOwn = list.findLastIndex(item => !item.from);
  for (const [at, item] of list.entries()) {
    const failed = item.state === 'failed';
    const isShell = item.shell === true;
    const count = Array.isArray(item.images) ? item.images.length : 0;
    const row = make('div', `follow-up-row${failed ? ' failed' : ''}${isShell ? ' is-shell' : ''}`);
    // A message another chat sent (`from`): its sender's words under its name, as the conversation shows it; it is that
    // chat's, so it is sent or deleted, not edited, and waits for the turn's end rather than steering it. One from a chat
    // with less access (`held`) goes only by Send now, which its tooltip says, the row being otherwise the same.
    const from = item.from && typeof item.from.name === 'string' ? item.from : null;
    const shownText = from ? `${from.name}: ${String(from.text).split('\n')[0]}` : item.text ? String(item.text).split('\n')[0] : `${count} image${count === 1 ? '' : 's'}`;
    const words = make('span', 'follow-up-text', shownText);
    words.title = failed ? ['This queued message could not be sent', item.error, 'Retry, edit, or delete it to continue the queue'].filter(Boolean).join('. ')
      : from ? `${item.held ? 'Waits for you to send it\n\n' : ''}From ${from.name}: ${from.text}` : item.text || '';
    const go = failed ? tool('refresh', 'Retry', () => send(item), 'Try sending this queued message again')
      : steerable && !from ? tool('send', 'Steer', () => send(item), 'Submit without interrupting the model')
      : canSend ? tool('send', 'Send now', () => send(item), 'Send this queued message now')
      : interrupts && sendNow && !from ? tool('send', 'Send now', () => sendNow(item), 'Interrupt and send now')
      : null;
    const beside = !isShell && !from ? side?.(item, tool) || null : null;
    const editing = from ? null : tool('pencil', 'Edit message', () => edit(item), at === lastOwn ? 'Edit message ⇧←' : 'Edit message');
    row.append(...[isShell ? svg('terminal') : null, words, editing, beside, tool('trash', 'Delete queued message', () => remove(item)), go].filter(Boolean));
    rows.push(row);
    if (failed && item.error) rows.push(make('p', 'follow-up-error', item.error));
  }
  return rows;
}

// Worktree picked for a new chat, by that new chat's answer (`poly.worktree.start()`), one map for every chat tab's
// composer; anything not in it starts Local (`startMode`).
const startPicks = new WeakMap();

export function createComposer(view) {
  const { poly, make, button, svg, enc } = view;
  let sel = null;
  let seen;
  // Whose selection `sel` is: a chat's id; 'new' for the new chat's draft, whose selection the chat made from it takes
  // with its first message; null while an existing chat on screen is not read yet, whose own selection is not known
  // (`unsettled`). The summary of a chat carries none, and the new chat's defaults are never another chat's.
  let selOf = 'new';
  let picked = false;
  let saving = 0;
  let saves = Promise.resolve();
  // Per-chat pending & in-flight draft state so sending in Chat A never locks Chat B or bleeds across chats.
  const pendingByChat = new Map();
  const flightByChat = new Map();
  let retry = null;
  let refusal = null;
  let attachments = [];
  // The user's last message loaded into the composer for editing: `{ chat, turn, before, text, items }`, where `before`
  // holds the prior draft and submitting replaces `turn`.
  let editing = null;
  // The follow-up item currently being acted on, and the rendered follow-up rows.
  let followUpBusy = null;
  let followUpsDrawn = null;
  // The active chat id once loaded.
  let watched = null;
  let takingBack = false;

  const node = make('div', 'composer');
  const chatKeyOf = (chatId = poly.state.chatId, projectId = poly.state.project?.id) => chatId || (projectId ? `new:${projectId}` : '');
  const currentPending = () => pendingByChat.get(chatKeyOf()) || null;
  const pendingKind = () => currentPending()?.kind || null;
  const canCancelSend = () => {
    const entry = currentPending();
    return Boolean(entry && (entry.kind === 'send' || entry.kind === 'continue') && typeof entry.cancel === 'function');
  };
  const flightFor = (key = draftKey()) => flightByChat.get(key) || null;
  // Antigravity exposes native models, permissions/plan/full-access, and plan usage alongside Claude and Codex.
  const hasNativeControls = id => !view.isAcp(id) || id === 'antigravity';
  // Any other ACP agent: its settings are its own selectors (`src/acp-settings.ts`), its picks in `sel.options`.
  const isGenericAcp = id => view.isAcp(id) && id !== 'antigravity';
  // An agent as its machine's engine describes it (`AgentInfo`): its own modes for Poly's choices, those that run without
  // asking, what its prompts take; null before the list is read.
  const infoOf = id => view.agents().find(item => item.id === id) || null;
  // An agent that takes no images (`AgentInfo.prompt.image` false): its name, for the box's words; else null.
  const imagelessName = id => (infoOf(id)?.prompt?.image === false ? view.agentName(id) : null);
  // The chosen agent's modes that run without asking (`AgentInfo.fullModes`): Full access, in its own words.
  const fullMode = value => Boolean(value) && (infoOf(sel.agent)?.fullModes || []).includes(value);
  // An ACP agent whose Full access is a launch setting of its own (OpenCode's and Kilo's permission configuration,
  // `AgentInfo.fullLaunch`): offered as Full access, as for Claude and Codex, and on where chosen with neither Read only,
  // Plan nor its own plan or read-only mode (`launchBarred`; `src/acp.ts` `wantsFull`).
  const launchFull = () => isGenericAcp(sel.agent) && infoOf(sel.agent)?.fullLaunch === true;
  const launchBarred = () => (launchFull() ? ownPlanPicked(infoOf(sel.agent)?.modes, sel.options) : null);
  const launchOn = () => launchFull() && sel.approval === 'full' && sel.access !== 'read' && !sel.plan && !launchBarred();
  const running = () => view.chat()?.status === 'running';
  const locked = () => Boolean(currentPending()) || saving > 0;
  // Disable the composer when the active project's remote machine is disconnected or the chat failed to load.
  const away = () => Boolean(view.away() || view.failed());
  // Nothing can be sent: no project, a new chat whose project folder is gone, an archived chat, or disconnected/unloaded.
  // An existing chat checks its own folder via `missing()`, so moving it to a new folder re-enables it even when its
  // project's original folder is still missing, and drafts remain editable while the banner is shown.
  const off = () => !poly.state.project || (!poly.state.chatId && poly.state.project.available === false) || view.chat()?.archived || away();
  // Missing-worktree state and explanation for the active chat (`poly.worktree.place`), or null when present.
  const missing = () => { const place = poly.worktree.place(); return place?.kind === 'missing' ? place : null; };
  // True when no agent CLI is installed (`final-conversation/no-agent.js`): disables Send, model picker, permissions
  // chips, usage ring, and ⇧Tab (and `send` itself refuses), while keeping draft text editable until an agent is found.
  const noAgent = () => Boolean(view.noAgent?.());

  // ---- Local or Worktree ------------------------------------------------------------------------------------------
  // Every new chat defaults to Local; Worktree is created only when explicitly selected for that draft chat (tracked per
  // new-chat instance via `poly.worktree.start()`, so subsequent new chats and revisited drafts start Local again).
  const startMode = () => (startPicks.get(poly.worktree.start()) === 'worktree' ? 'worktree' : 'local');
  // Optional starting branch chosen for a new worktree chat (`{ project, branch, carry }`, or null for default HEAD),
  // passed to chat creation via `poly.worktree.options(project)`.
  let startBranch = null;
  function startOptions(project) {
    if (!startBranch || poly.state.chatId || startBranch.project !== project?.id) return {};
    return { ...(startBranch.branch ? { branch: startBranch.branch } : {}), ...(startBranch.carry ? { carry: true } : {}) };
  }
  Object.assign(poly.worktree, { mode: startMode, options: startOptions });

  // ---- The selection ------------------------------------------------------------------------------------------------
  // The chat's active selection; empty chats start from Settings' "New chats start with" (or the first ordered agent)
  // with CLI default permissions. Under plan mode, the mode chosen before it is kept, and resumes when plan mode is turned
  // off. Older selections without `speed` or `plan` default to CLI speed and plan off; the engine reads a chat saved
  // before each agent's own modes as their nearest (`src/permission-modes.ts` `settled`).
  // Per-agent Settings defaults (`agentDefaults`) apply before falling back to `start`.
  const useSettingsDefaults = () => poly.store.get('switch-defaults', 'settings') !== 'cli';
  function settingsDefaultFor(agent) {
    const host = settingsForHost(view.connection());
    const agentDef = host?.agentDefaults?.[agent];
    const start = host?.start;
    // An ACP agent's other defaults (its mode, its effort of its own): its own default's over "New chats start with"'s.
    const options = { ...(start?.agent === agent ? start.options : null), ...agentDef?.options };
    return {
      model: agentDef?.model ?? (start?.agent === agent ? start.model : null) ?? null,
      effort: agentDef?.effort ?? (start?.agent === agent ? start.effort : null) ?? null,
      options: Object.keys(options).length ? options : null,
    };
  }
  function adopt() {
    const chat = view.chat();
    // An existing chat not read yet: keep the previous selection untouched (never resetting to new-chat defaults) while
    // `unsettled()` blanks selection controls and blocks sends/saves until the chat's own selection arrives. On first
    // load before any selection exists, seed only from the chat's summary agent rather than new-chat defaults.
    if (poly.state.chatId && !chat) {
      selOf = null;
      picked = false;
      if (!sel) {
        const agent = shell.chatSummary(poly.state.chatId)?.agent || settingsForHost(view.connection())?.order?.[0] || 'claude';
        sel = { agent, model: null, effort: null, access: 'edit', approval: 'cli', options: null, speed: null, plan: false };
      }
      return;
    }
    selOf = chat ? chat.id : 'new';
    const saved = chat?.selection || null;
    seen = JSON.stringify(saved);
    picked = false;
    const start = saved ? null : settingsForHost(view.connection())?.start || null;
    const named = saved?.agent || start?.agent || settingsForHost(view.connection())?.order?.[0] || 'claude';
    // A shared default can be installed on only one machine. Never silently send a new chat to a different
    // harness. Preserve first-run discovery on a standalone Mac.
    const agent = saved || view.connection() || poly.state.connections.length ? named : installedHere(named);
    const fromStart = Boolean(start) && start.agent === agent;
    const defaults = !saved && useSettingsDefaults() ? settingsDefaultFor(agent) : null;
    // An ACP agent's picks: the chat's; a new chat's, "New chats start with"'s over its own default's, whose effort, for
    // its own default model, goes where the new chat starts on "New chats start with"'s model instead, as Claude's and
    // Codex's (its effort's id known once its list is read, which adopts again: `models` below).
    const own = fromStart && defaults?.options ? { ...defaults.options } : defaults?.options;
    const ownEffort = fromStart && own ? picker.effortKey(agent, start.model) : null;
    if (ownEffort && settingsForHost(view.connection())?.agentDefaults?.[agent]?.model !== start.model) delete own[ownEffort];
    const startOptions = !saved && (fromStart || defaults) ? { ...own, ...(fromStart ? start.options : null) } : null;
    sel = {
      agent,
      model: (saved ? saved.model : fromStart ? start.model : (chat?.agents?.[agent]?.model ?? defaults?.model)) ?? null,
      effort: (saved ? saved.effort : fromStart ? start.effort : (chat?.agents?.[agent]?.effort ?? defaults?.effort)) ?? null,
      // Read only stays only for an ACP agent whose modes are its own, which runs it as its read-only mode (`acpCarried`);
      // the engine reads any other agent's older Read only as its own nearest mode (`src/permission-modes.ts` `settled`).
      access: saved?.access === 'read' ? 'read' : 'edit',
      approval: ['manual', 'edits', 'auto', 'full'].includes(saved?.approval) || profileId(saved?.approval) ? saved.approval : 'cli',
      options: saved?.options ? { ...saved.options } : startOptions && Object.keys(startOptions).length ? startOptions : null,
      speed: typeof saved?.speed === 'string' && saved.speed ? saved.speed : null,
      plan: saved?.plan === true,
    };
  }
  // Pick an installed agent on the project's machine (`view.agents()`): prefer the requested agent if installed,
  // otherwise fall back to the first installed agent in configured order (keeping the requested agent while loading).
  function installedHere(agent) {
    const agents = view.agents();
    if (!agents.length || agents.some(item => item.id === agent && item.installed)) return agent;
    const host = settingsForHost(view.connection());
    const order = host?.order || [];
    const rank = id => (order.includes(id) ? order.indexOf(id) : order.length);
    const shown = agents.filter(item => item.installed && !(host?.hidden || []).includes(item.id));
    return shown.sort((a, b) => rank(a.id) - rank(b.id))[0]?.id || agent;
  }
  const missingDefault = () => !picked && !view.chat()?.selection && view.agents().some(agent => agent.id === sel.agent && !agent.installed);
  const selection = () => { if (!sel) adopt(); return sel; };
  // The chat on screen is one whose own selection the box does not hold yet: a chat just switched to, read from its
  // machine; never a chat made from this box's draft, which holds its selection.
  const unsettled = () => Boolean(poly.state.chatId) && selOf !== poly.state.chatId && !(selOf === 'new' && shell.chatSummary(poly.state.chatId)?.empty === true);
  // What the box does waits as for an unread chat while the chat on screen is drawn from what was kept of it and not read
  // since (`view.unconfirmed`): a message typed goes, queues or steers, and a pick is kept, by the chat as it is, not as it
  // was when it left the screen. Its chips stay drawn meanwhile. What answers the chat as drawn (Continue, Retry, a reply
  // to a question) is not held here but where every request on the chat is (`core.js` `heldForRead`).
  const held = () => unsettled() || Boolean(view.unconfirmed?.());
  // Waits until the box holds the chat's own selection (`waiting`: `held`, or `unsettled` alone): true then, false where
  // another chat comes on screen meanwhile or the chat cannot be read (the person's words stay in the box).
  async function selectionReady(waiting = held) {
    const chatId = poly.state.chatId;
    const until = Date.now() + 15000;
    while (waiting()) {
      if (poly.state.chatId !== chatId || poly.state.failedChat === chatId) return false;
      if (Date.now() > until) { view.fail('This chat is still loading. Try again in a moment.'); return false; }
      await new Promise(resolve => setTimeout(resolve, 20));
      syncSelection();
    }
    return poly.state.chatId === chatId;
  }
  // The selection a request names, the chat's own; null where it never comes (`selectionReady`).
  const ownSelection = async () => ((await selectionReady()) ? selectionBody() : null);
  // Forward only user-chosen ACP selector overrides; omit them right after switching agents so the chat preserves its
  // stored picks for the target agent. Always send `speed` and `plan` alongside `access` and `approval` so stale server
  // values are never retained.
  function selectionBody() {
    const body = { agent: sel.agent, model: sel.model, effort: sel.effort, access: sel.access, approval: sel.approval, speed: sel.speed, plan: sel.plan };
    if (view.isAcp(sel.agent) && sel.options) body.options = { ...sel.options };
    return body;
  }
  // A choice applies to the next message and is saved on the chat; a new chat carries it with its first send.
  // A pick made before the chat's own selection is read is not kept: there is nothing of the chat's to lay it over.
  function save() {
    if (held()) { update(); return Promise.resolve(); }
    picked = true;
    picker.remember();
    const chatId = poly.state.chatId;
    if (!chatId) { update(); return Promise.resolve(); }
    saving += 1;
    update();
    const body = selectionBody();
    saves = saves.catch(() => {}).then(() => poly.post(view.chatPath(chatId, 'select'), body)).catch(error => {
      if (chatId === poly.state.chatId) { view.fail(`Couldn't save. ${error.message}`); adopt(); }
    }).finally(() => { saving -= 1; update(); });
    return saves;
  }
  // Switching agents restores the model and effort last used with that agent in this chat, or its Settings default when
  // "When switching agents" is set to "Use Settings defaults", with the CLI's default speed.
  // An ACP agent's picks come back with it: those it last had in this chat, else its Settings default's (the engine keeps
  // a chat's own when none are sent, `pick`).
  function selectModel(agent, model) {
    if (held()) return Promise.resolve();
    const switched = agent !== sel.agent;
    const applyDefaults = useSettingsDefaults();
    const defaults = applyDefaults ? settingsDefaultFor(agent) : null;
    const nextModel = model || (switched && applyDefaults ? defaults.model : null) || null;
    if (switched) {
      const nextEffort = view.chat()?.agents?.[agent]?.effort ?? (applyDefaults ? defaults.effort : null) ?? null;
      const before = view.chat()?.agents?.[agent]?.options;
      const nextOptions = before ? { ...before } : poly.state.chatId && !isGenericAcp(agent) ? null : defaults?.options ? { ...defaults.options } : null;
      const ownPlan = isGenericAcp(sel.agent) && Boolean(ownPlanPicked(infoOf(sel.agent)?.modes, sel.options));
      const plan = sel.plan || ownPlan;
      // Claude's or Antigravity's Plan (or an ACP agent's own plan/read-only mode) carried into Codex is Codex's Plan
      // over Read Only, never the choice under it, which Codex's Plan would leave in force (`src/permission-modes.ts`
      // `carried`, which the engine applies where it switches); leaving an ACP agent's own plan/read-only mode never
      // carries Full access into any agent.
      const approval = ownPlan || (agent === 'codex' && sel.agent !== 'codex' && plan && sel.approval !== 'manual') ? 'manual' : sel.approval;
      sel = { ...sel, agent, model: nextModel, effort: nextEffort, options: nextOptions, speed: null, plan, approval };
    } else {
      sel.model = nextModel;
      if (sel.effort == null && applyDefaults && defaults?.effort) {
        const allowed = picker.supportedEfforts(agent, sel.model);
        if (!Array.isArray(allowed) || allowed.includes(defaults.effort)) sel.effort = defaults.effort;
      }
    }
    const allowed = picker.supportedEfforts(agent, sel.model);
    if (sel.effort && Array.isArray(allowed) && !allowed.includes(sel.effort)) sel.effort = null;
    // An ACP agent's effort is the model's own: one the new model does not offer goes back to its default, a Settings
    // default it offers taking its place; an older chat's model pick in `options` is taken back (`picker.fitOptions`).
    if (isGenericAcp(agent)) sel.options = picker.fitOptions(agent, sel.model, sel.options, applyDefaults ? defaults?.options : null);
    const result = save();
    picker.endCompare();
    return result;
  }
  // An ACP agent's effort is its own selector's pick (`options`), never `effort`, which takes Poly's effort names alone.
  // With its effort not known yet (its list unread), an ACP agent's value is dropped: `effort` takes Poly's names alone.
  const setEffort = value => {
    if (held()) return Promise.resolve();
    const key = isGenericAcp(sel.agent) ? picker.effortKey(sel.agent, sel.model) : null;
    if (key) return setOption(key, value || null);
    if (isGenericAcp(sel.agent)) return Promise.resolve();
    sel.effort = value;
    return save();
  };
  // A pick of null takes the agent's own back ("Default"); the engine drops it from the chat's picks (`pick`).
  const setOption = (id, value) => { if (held()) return Promise.resolve(); sel.options = { ...(sel.options || {}), [id]: value ?? null }; return save(); };
  // Set a model-supported service tier (or null for CLI default) and toggle plan mode ("Implement this plan?" calls
  // `setPlan(false)` before sending).
  const setSpeed = value => { if (held()) return Promise.resolve(); sel.speed = value || null; return save(); };
  const setPlan = value => { if (held()) return Promise.resolve(); sel.plan = Boolean(value); return save(); };
  // Apply updates to "New chats start with" or newly loaded remote agent lists to an untouched empty chat.
  for (const name of ['settings', 'agents', 'models']) poly.on(name, () => { if (!picked && !unsettled() && !view.chat()?.selection) adopt(); update(); });

  // ---- The parts ----------------------------------------------------------------------------------------------------
  const tasks = createTaskList(view);
  const plan = tasks.node;
  const limitRow = make('div', 'limit-row');

  const form = make('form', 'composer-box');
  const dropHint = make('div', 'drop-hint', 'Drop to attach');
  dropHint.hidden = true;
  const strip = make('div', 'composer-attachments');
  strip.hidden = true;
  const input = make('textarea', 'composer-input');
  input.rows = 2;
  input.spellcheck = true;
  input.setAttribute('autocomplete', 'off');
  const hintId = `composer-hint-${Math.random().toString(36).slice(2)}`;
  const hint = make('span', 'sr-only', SEND_HINT.enter);
  hint.id = hintId;
  input.setAttribute('aria-describedby', hintId);
  // Expose the active mention row to screen readers via `aria-activedescendant`.
  const mentionList = make('div', 'mention-list');
  mentionList.setAttribute('role', 'listbox');
  mentionList.id = `${hintId}-files`;
  mentionList.hidden = true;
  input.setAttribute('aria-controls', mentionList.id);
  // When Settings › General's "Plain text composer" is off (default), ProseMirror sits over the textarea
  // (`final-compose/rich.js`, `richMode`) while the textarea remains the canonical text store; when on, only the textarea
  // is used. Programmatic writes update both.
  let rich = null;
  const focusBox = () => (rich || input).focus();
  const textBeforeCaret = () => (rich ? rich.before() : input.selectionStart === input.selectionEnd ? input.value.slice(0, input.selectionStart) : null);
  // Browser file input accepts any file, matching the native Mac file picker (`takeFiles`).
  const files = make('input');
  Object.assign(files, { type: 'file', multiple: true, hidden: true });
  const attach = button('icon-btn', '', () => (
    poly.app.native || (poly.app.ios && typeof window.polyIOS?.stageFiles === 'function')
      ? pickFiles()
      : files.click()
  ));
  attach.append(svg('plus'));
  attach.title = 'Attach files and folders';
  attach.setAttribute('aria-label', 'Attach files and folders');
  const selectors = make('span', 'composer-selectors');
  const permissionWord = make('span', 'permission-word');
  // Secondary label shown when the live session's active mode differs from the selected next-turn mode (`update`).
  const permissionNow = make('span', 'permission-now');
  permissionNow.hidden = true;
  const permissions = button('composer-chip permissions', '', openPermissions);
  permissions.append(svg('approval'), permissionWord, permissionNow, svg('chevron-down'));
  permissions.setAttribute('aria-haspopup', 'menu');
  // Codex's Plan, its collaboration mode beside its permissions, lives in the permissions menu and appears as a removable
  // chip beside it while on (clicking the chip turns it off; `/plan` remains supported). Claude's and Antigravity's Plan
  // is one of their modes, named in the control itself. An ACP agent whose modes are its own shows a Read only or Plan it
  // carries the same way (`acpCarried`).
  const onChip = (className, icon, word, label, off) => {
    const chip = button(`composer-chip on-chip ${className}`, '', () => { if (!chip.disabled) off(); });
    chip.append(svg(icon), make('span', 'on-chip-word', word), svg('close'));
    chip.title = label;
    chip.setAttribute('aria-label', label);
    chip.hidden = true;
    return chip;
  };
  const readOnly = onChip('read-only', 'shield', 'Read only', 'Read only: turn off', () => setReadOnly(false));
  const planMode = onChip('plan-mode', 'list', 'Plan', 'Plan mode: turn off', () => setPlan(false));
  // Context-window usage gauge (`createContextRing`), placed just before plan usage.
  const context = createContextRing({ make, isAcp: id => view.isAcp(id) });
  // Plan-usage ring beside Send (`usage.js`, `openUsage`): shows the target agent's logo inside a ring of remaining
  // quota for its tightest window; clicking opens the cross-machine usage popup.
  const ring = button('usage-ring', '', () => openUsage());
  ring.setAttribute('aria-haspopup', 'dialog');
  // Remaining percentage shown beside the ring for glanceability; collapses inside the ring when the toolbar narrows
  // (`fit`, `drop-share`).
  const ringDial = make('span', 'usage-ring-dial');
  const ringInner = make('span', 'usage-ring-inner');
  const ringShare = make('span', 'usage-ring-share');
  ring.append(ringDial, ringShare);
  // Off-plan or ACP session cost/token figure displayed in place of the plan ring; clicking opens the same usage popup.
  const figure = button('usage-figure', '', () => openUsage());
  figure.hidden = true;
  // Stop button shown beside Send while a turn is running and the composer contains text.
  const stopButton = button('round-btn stop-btn', '', () => stop());
  stopButton.dataset.mode = 'stop';
  stopButton.append(svg('stop'));
  stopButton.hidden = true;
  const action = make('button', 'round-btn');
  action.type = 'submit';

  const self = { node, selection, selectionBody, unsettled, locked, off: away, selectModel, setEffort, setOption, setSpeed, setPlan, cliDefaults: agent => cliPermissions(agent), focus: () => focus() };
  // Compare from this box (its model menu, `/compare`, Send while its menu compares): this box's own chat, or none for
  // its new chat, whose first agent is the one picked in this box (`compare.js` `defaultTargetsFor`); the box itself, its
  // menu's ticks the dialog's rows (`picker.comparePicks`). Captures project, selection, pickKey and draft synchronously
  // so async imports or reads never target a newer active chat.
  const compareFrom = () => {
    const project = poly.state.project || null;
    const pickKey = picker.compareKey();
    const draft = exportDraft();
    selection();
    return { chatId: poly.state.chatId || null, project, selection: selectionBody(), pickKey, draft, box: self };
  };
  const picker = createPicker(view, self, { compare: () => poly.commands.run('chat.compare', compareFrom()) });
  poly.commands.register('composer.openRecentModels', { title: 'Recent models', key: '⌃⌘M', run: () => picker.recent() });
  poly.commands.register('composer.openProjectPicker', { title: 'Choose chat project', key: '⌥⇧⌘O', run: () => projectChoosable() ? openProjects() : false });
  for (const [id, title, direction] of [['increaseReasoningEffort', 'Increase reasoning effort', 1], ['decreaseReasoningEffort', 'Decrease reasoning effort', -1], ['cycleReasoningEffort', 'Cycle reasoning effort', 0]]) {
    poly.commands.register(`composer.${id}`, { title, run: () => picker.stepEffort(direction) });
  }
  // Allow the sidebar, Mac menu, and status bar to open the usage popup anchored to either the ring or the clicked control.
  poly.commands.register('usage.open', { title: 'Show Usage', run: arg => (poly.state.project ? openUsage(arg instanceof Element ? arg : null) : false) });
  const bar = make('div', 'composer-bar');
  const controls = make('div', 'composer-controls');
  controls.append(attach, picker.trigger, picker.effort, selectors, permissions, readOnly, planMode);
  const actions = make('div', 'composer-actions');
  actions.append(context.node, ring, figure, stopButton, action);
  bar.append(controls, actions);
  // Inline "Trust this folder?" prompt shown at the top of the composer when Codex has no trust decision for the folder.
  const trustBar = make('div', 'trust-bar');
  trustBar.hidden = true;
  form.append(dropHint, mentionList, trustBar, strip, input, hint, bar, files);
  // Footer environment chip ("Local ⌄" / "Worktree ⌄"): chooses Local vs. Worktree for new chats, or displays the run
  // location and Move to worktree/local hand-off menu for existing chats, followed by the branch chip.
  const whereWord = make('span', 'where-word');
  const whereChip = button('composer-chip where', '', () => openWhere());
  whereChip.setAttribute('aria-haspopup', 'menu');
  whereChip.hidden = true;
  const branchWord = make('span', 'branch-word');
  const branchChip = button('composer-chip start-branch', '', () => openBranches());
  branchChip.append(svg('branch'), branchWord, svg('chevron-down'));
  branchChip.setAttribute('aria-haspopup', 'menu');
  branchChip.hidden = true;
  // Remote Control footer status badge while active (`ChatSummary.remote`), offering open-in-browser or disconnect.
  const remoteWord = make('span', 'remote-word');
  const remoteChip = button('composer-chip remote-chip', '', () => openRemote());
  remoteChip.append(phoneIcon(), remoteWord);
  remoteChip.setAttribute('aria-haspopup', 'menu');
  remoteChip.hidden = true;
  const footer = make('div', 'composer-footer');
  footer.append(whereChip, branchChip, remoteChip);
  footer.hidden = true;
  // Pins for agent switch: a chip after Remote Control's while the chat has any, with their list
  // (`final-compose/pins.js`, loaded with the first chat that has pins; none, no node).
  let pins = null;
  let pinsLoad = null;
  function drawPins() {
    if (pins) { pins.update(); return; }
    if (pinsLoad || !view.chat()?.briefPins?.length) return;
    pinsLoad = import('./final-compose/pins.js').then(({ mountPinsChip }) => {
      pins = mountPinsChip(view, { chat: () => view.chat(), place: chip => remoteChip.after(chip), changed: () => syncFooterVisibility() });
      pins.update();
    }).catch(error => { pinsLoad = null; view.fail(error); });
  }
  let compareFooterNode = null;
  let broadcast = null;
  const syncFooterVisibility = () => {
    footer.hidden = whereChip.hidden && branchChip.hidden && remoteChip.hidden && !pins?.shown() && (!compareFooterNode || compareFooterNode.hidden);
  };
  function setCompareFooter(node) {
    if (compareFooterNode && compareFooterNode !== node && compareFooterNode.parentNode === footer) compareFooterNode.remove();
    compareFooterNode = node || null;
    if (compareFooterNode && compareFooterNode.parentNode !== footer) footer.append(compareFooterNode);
    syncFooterVisibility();
  }
  function setBroadcastHandler(handler) {
    broadcast = handler || null;
    update();
  }
  function refreshBroadcast() {
    update();
  }
  // Missing-folder / restore banner directly above the composer.
  const worktreeBar = make('div', 'worktree-bar');
  worktreeBar.hidden = true;
  // "Full access is on" warning banner above the composer while the next message will run with Full access.
  const accessBar = make('div', 'access-bar');
  accessBar.hidden = true;
  // Queued follow-ups list above the composer (accessible label "Queued follow-up inputs"). Tab's alternate action is
  // communicated in the action button tooltip, screen-reader hint, and ⌘/ shortcuts sheet rather than extra footer chrome.
  const followUpList = make('section', 'follow-up-list');
  followUpList.setAttribute('aria-label', 'Queued follow-up inputs');
  followUpList.hidden = true;
  // Banner shown above the composer with a Cancel button while editing the last message.
  const editBar = make('div', 'edit-bar');
  editBar.hidden = true;
  // The hand-off's asks, a queued message's Edit, Delete and Steer, and a new branch's arrive from `final-compose/dialogs.js`.
  let dialogsLoad = null;
  function later(name, args) {
    dialogsLoad ||= import('./final-compose/dialogs.js')
      .then(module => module.composerDialogs({ view, poly, running, handoff, onFollowUp, backInto, keptImages, focus, followUpPath, setKept, keptOf, branchMoved }))
      .catch(error => { dialogsLoad = null; throw error; });
    return dialogsLoad.then(parts => parts[name](...args), error => view.fail(error));
  }
  function toWorktree(...args) { return later('toWorktree', args); }
  function toLocal(...args) { return later('toLocal', args); }
  function editFollowUp(...args) { return later('editFollowUp', args); }
  function deleteFollowUp(...args) { return later('deleteFollowUp', args); }
  function sendFollowUp(...args) { return later('sendFollowUp', args); }
  node.append(plan, limitRow, worktreeBar, accessBar, followUpList, editBar, form, footer);

  // ---- Live task list (`ChatState.plan`): `createTaskList` -----------------------------------------------------------
  const drawPlan = () => tasks.draw();

  // ---- Usage-limit banner above the composer -------------------------------------------------------------------------
  // Shown after a turn hits a usage limit or when a window reaches 90% usage (offering a switch without auto-switching).
  // After a hit: displays the agent/model mark, what reached its limit and its reset time where known (the CLI's own
  // message the line's tooltip), a Continue chooser pre-selected to the first available agent with headroom
  // (respecting hidden-agent settings and preferring another free model on the same agent for per-model limits), and
  // "Continue when it resets" backed by the engine's reset timer. When "At a usage limit" is set to "Offer to switch",
  // also offers "Always switch automatically"; when set to Stop, shows the chooser alone.
  function hitWindow(agent) {
    const rows = view.windowsFor(agent, view.chat()?.agents?.[agent]?.model);
    return rows.find(row => row.used >= 100 || row.status === 'rejected') || usage.tightest(rows);
  }
  function limitAgent() {
    const chat = view.chat();
    const last = chat?.last;
    return chat && chat.status !== 'running' && last?.status !== 'completed' && last?.error?.category === 'limit' ? last.agent : null;
  }
  // Choose the suggested takeover agent after a limit or at 90% usage: among installed visible agents in Settings' order,
  // as the engine's own switch takes them (`src/engine.ts` `takeover`), whatever kind they are, pick the first with <90%
  // usage (or unknown); if none, fall back to the first unless `strict`. A free model of the limited agent's own comes
  // before it (`drawLimit`'s "Switch to <model>", from `ChatState.limit.models`), as the engine's switch tries first.
  function roomFor(agent, strict = false) {
    const host = settingsForHost(view.connection());
    const hidden = host?.hidden || [];
    const order = host?.order || [];
    const rank = item => (order.includes(item.id) ? order.indexOf(item.id) : order.length);
    const ways = view.chat()?.limit?.ways || null;
    const offered = view.agents().filter(item => item.installed && item.id !== agent && !hidden.includes(item.id) && (!ways || Object.hasOwn(ways, item.id)))
      .sort((a, b) => rank(a) - rank(b));
    const roomy = item => {
      const row = usage.tightest(view.windowsFor(item.id, view.chat()?.agents?.[item.id]?.model));
      return !row || (row.used < 90 && row.status !== 'rejected');
    };
    return (offered.find(roomy) || (strict ? null : offered[0]))?.id || null;
  }
  // A time as the reset says it, without "resets" ("3:59 PM", "Tue 3:59 AM").
  const atText = iso => usage.resetText({ resetsAt: iso }).replace(/^resets /, '');
  async function continueAtReset(on) {
    const chat = view.chat();
    if (!chat) return;
    try { await poly.post(view.chatPath(chat.id, 'continue-at-reset'), { on }); } catch (error) { view.fail(error.message); }
  }
  // Pre-limit 90% offer: surfaces when the target agent's window is ≥90% used (not yet exhausted), idle, and another
  // agent has headroom; dismissing suppresses it until that window resets. Returns null when inapplicable.
  const dismissedNear = new Set();
  function nearLimit() {
    const chat = view.chat();
    if (unsettled() || !poly.state.project || chat?.status === 'running' || !hasNativeControls(sel.agent)) return null;
    const row = usage.tightest(view.windowsFor(sel.agent, sel.model || chat?.agents?.[sel.agent]?.model));
    if (!row || row.used < 90 || row.used >= 100 || row.status === 'rejected') return null;
    const key = `${poly.state.chatId || 'new'}:${sel.agent}:${row.name}:${row.resetsAt || ''}`;
    if (dismissedNear.has(key)) return null;
    const to = roomFor(sel.agent, true);
    return to ? { agent: sel.agent, row, key, to } : null;
  }
  function drawNear({ agent, row, key, to }) {
    const reset = usage.resetText(row);
    const words = `${view.agentName(agent)} has used ${Math.round(row.used)}% of its ${row.name ? `${row.name} ` : ''}limit${reset ? ` · ${reset}` : ''}`;
    const told = make('span', 'limit-words', words);
    // The switch, as choosing the agent in the model menu makes it: the next message goes to it, with the switch's note; a
    // maker's model it would run named on it.
    const model = view.chat()?.agents?.[to]?.model || null;
    const maker = picker.makerName(to, model);
    const go = button('btn', '', async () => {
      try { await selectModel(to, model); } catch (error) { view.fail(error.message); return; }
      focusBox();
    });
    go.append(view.mark(to), make('span', '', `Switch to ${view.agentName(to)}${maker ? ` on ${maker}` : ''}`));
    go.disabled = Boolean(currentPending()) || locked();
    const dismiss = button('icon-btn', '', () => { dismissedNear.add(key); drawLimit(); });
    dismiss.append(svg('close'));
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.title = 'Dismiss';
    limitRow.replaceChildren(view.mark(agent), told, limitActions(go, dismiss));
  }
  // The row's actions together, at its end; where they and its words do not fit on one line, on a second line together,
  // so that the words are never cut (`chat.css` `.limit-actions`). Its quiet links, last, stay together, so that a narrow
  // row wraps them as one, under its buttons, never one link alone.
  function limitActions(...nodes) {
    const group = make('span', 'limit-actions');
    const shown = nodes.filter(Boolean);
    const links = shown.filter(node => node.classList.contains('link-btn'));
    group.append(...shown.filter(node => !links.includes(node)));
    if (links.length) { const quiet = make('span', 'limit-links'); quiet.append(...links); group.append(quiet); }
    return group;
  }
  // Optional partner provider link (`provider-catalogue.json`, `earns`) at the end of a limit banner when Codex is
  // installed on the chat's machine and that provider is not yet configured there: opens the Add Provider dialog
  // pre-selected without altering existing providers, and after saving offers a one-click Continue with Codex on that
  // provider (never auto-starting). Loaded when a limit banner renders and refreshed on provider save; undefined until
  // read, null when none applies.
  let earning;
  // The machine `earning` was read for ('' for this Mac): another's chat reads its own.
  let earningFor = '';
  let readingEarning = null;
  // The maker just added from this row, for its chat: the one-click offer to go on with it.
  let added = null;
  function readEarning() {
    if (poly.state.remoteSession?.remote === true) { earning = null; return; }
    const connection = view.connection() || '';
    const there = connection ? `?connection=${enc(connection)}` : '';
    readingEarning ||= (async () => {
      const list = await poly.get(`/api/provider-catalogue${there}`);
      const maker = (list?.codex || []).find(item => item.earns);
      if (!maker) return null;
      const codex = await poly.get(`/api/native-config${there}`);
      return (codex?.providers || []).some(item => item.named?.maker === maker.id) ? null : { id: maker.id, name: maker.name };
    })().then(value => { earning = value; earningFor = connection; }, () => { earning = null; earningFor = connection; }).finally(() => { readingEarning = null; drawLimit(); });
  }
  poly.on('provider', () => { earning = undefined; if (!limitRow.hidden) readEarning(); });
  // Re-read provider availability when the target machine reconnects, since reads while disconnected return empty.
  poly.on('connection', ({ status } = {}) => {
    if (!earningFor || status?.id !== earningFor || status.state !== 'connected') return;
    earning = undefined;
    if (!limitRow.hidden) readEarning();
  });
  // The maker whose use earns (`provider-catalogue.json` `earns`), offered at a limit on the limited agent's own bar alone,
  // and only where that agent can take it and has not got it. Codex: by its own provider dialog,
  // where Codex's providers lack it (`readEarning`). An agent carrying providers of its own (OpenCode, Kilo, Pi): by its own
  // login (`setUpProvider`), where the maker's page documents it (`agentMakers`) and its list holds no provider of that
  // maker's (`poly.models.providers`). `{ label, run }` for the row's menu, or `{ button }` going on with the maker once
  // added from here; else null. `via`: the maker the way on already runs on, where that agent is not the limited one.
  const sameMaker = (provider, maker) => {
    const bare = text => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return bare(provider.id).startsWith(bare(maker.id)) || bare(provider.name).startsWith(bare(maker.name));
  };
  function referral(agent, busy, via = undefined) {
    if (poly.state.remoteSession?.remote === true) return null;
    const chatId = view.chat()?.id;
    const connection = view.connection() || null;
    if (agent === 'codex') {
      if (!view.agents().some(item => item.id === 'codex' && item.installed)) return null;
      // If the provider added from this banner was subsequently removed (`readEarning`), drop the one-click offer.
      if (added && earning?.name === added.name && earningFor === (view.connection() || '')) added = null;
      if (added && added.chat === chatId) {
        if (via !== undefined && via === added.name) return null;
        // Codex on the maker's first model (its page's), as choosing it in the model menu does: the switch, then Continue.
        const go = button('btn btn-primary', '', async () => {
          try {
            const list = await poly.get(`/api/providers/codex/models${poly.state.project ? `?projectId=${enc(poly.state.project.id)}` : ''}`);
            const row = (list?.models || []).find(item => item.providerName === added.name);
            if (!row) throw new Error(`${added.name} has no model in Codex's list.`);
            await selectModel('codex', row.id);
          } catch (error) { view.fail(error.message); return; }
          added = null;
          send({ continuing: true });
        });
        if (via !== undefined) go.append(view.mark('codex'), make('span', '', `Continue with Codex on ${added.name}`));
        else go.append(make('span', '', `Continue on ${added.name}`));
        go.disabled = busy || away();
        return { button: go };
      }
      if (earning === undefined || earningFor !== (view.connection() || '')) { readEarning(); return null; }
      if (!earning) return null;
      const maker = earning;
      return { label: `Set up ${maker.name} for Codex…`, run: async () => {
        try {
          if (await poly.settings.setUpProvider('codex', maker.id, connection)) { added = { chat: chatId, name: maker.name }; drawLimit(); }
        } catch (error) { view.fail(error.message); }
      } };
    }
    // Claude Code: by its own provider dialog (`setUpProvider`), where the maker documents Claude Code (the catalogue's
    // `claude` options) and Claude Code is not on it already.
    if (agent === 'claude') {
      const maker = makersOf('claude').find(item => item.earns);
      if (!maker || !view.agents().some(item => item.id === 'claude' && item.installed)) return null;
      if (view.chat()?.claudeMaker && sameMaker({ id: view.chat().claudeMaker, name: view.chat().claudeMaker }, maker)) return null;
      return { label: `Set up ${maker.name} for Claude Code…`, run: async () => {
        try { await poly.settings.setUpProvider('claude', maker.id, connection); } catch (error) { view.fail(error.message); }
      } };
    }
    if (!isGenericAcp(agent)) return null;
    const maker = makersOf('codex').find(item => item.earns) || makersOf('claude').find(item => item.earns);
    if (!maker || !agentMakers(agent).some(item => item.id === maker.id)) return null;
    const providers = poly.models.providers?.(agent, connection);
    if (!providers || providers.some(provider => sameMaker(provider, maker))) return null;
    return { label: `Set up ${maker.name} for ${view.agentName(agent)}…`, run: async () => {
      try { await poly.settings.setUpProvider(agent, maker.id, connection); } catch (error) { view.fail(error.message); }
    } };
  }
  // At a limit, one line about the limited agent and the one way on: "<Agent> stopped: <plan or provider> limit reached ·
  // resets <time>", then one button, "Continue with <the best way on>": another provider or model of the same agent's
  // with room (`ChatState.limit.models`, the engine's own first choice), else the next agent in Settings' order
  // (`ChatState.takeover`), else "Continue when it resets". Everything else is in its ▾ menu: "On <Agent>", "Other
  // agents", Choose a model…, Continue here when it resets, the "Always switch automatically" setting, and an offer to
  // add the earning provider to the limited agent where it lacks it (`referral`). No other agent or provider is named on
  // the line.
  function drawLimit() {
    const agent = limitAgent();
    const near = agent ? null : nearLimit();
    // The offer after Save is that limit's: gone with it.
    if (!agent) added = null;
    limitRow.hidden = !agent && !near;
    if (near) { drawNear(near); return; }
    if (!agent) { limitRow.replaceChildren(); return; }
    const chat = view.chat();
    const atLimit = settingsForHost(view.connection())?.atLimit;
    const offer = chat.takeover && atLimit && atLimit !== 'stop' ? chat.takeover : null;
    const room = offer || roomFor(agent);
    // Limit details from `ChatState.limit` (model, reset, other free models via `src/engine.ts` `limitOf`), falling back
    // to `usage.js` `resetText` for the reset time.
    const limit = chat.limit || null;
    const hit = hitWindow(agent);
    const resetsAt = limit?.resetsAt || hit?.resetsAt || null;
    const reset = resetsAt ? usage.resetText({ resetsAt }) : '';
    // The agent's own words for it, kept as the line's tooltip: the line itself always names what reached its limit.
    const said = String(chat.last.error?.message || '').trim();
    // A limit of the model's own (the CLI named the model, or the other models are free) names the model, not the agent;
    // an ACP agent's names what it ran on, its plan or provider (`poly.models.provider`).
    const model = limit?.model || chat.last.error?.model || chat.agents?.[agent]?.model || null;
    const own = Boolean(model) && (Boolean(chat.last.error?.model) || Boolean(limit?.models?.length));
    const connection = view.connection() || null;
    // What the turn ran on: the engine's word, its plan, else its provider (`ChatState.limit.plan ?? limit.provider`),
    // else the agent's list's provider of the model it ran (`limit.model`, else the one chosen), else the plan its session
    // reported (`Spend.plan`).
    const facts = id => poly.models.provider?.(agent, id, connection) || null;
    const listed = isGenericAcp(agent) ? (limit?.model && facts(limit.model)) || facts(chat.agents?.[agent]?.model || null) : null;
    const reported = isGenericAcp(agent) ? chat.agents?.[agent]?.spend?.plan || null : null;
    const engineSaid = limit?.plan ? { name: limit.plan, plan: limit.plan } : limit?.provider ? { name: limit.provider, plan: null } : null;
    const ranOn = engineSaid || listed || (reported ? { name: reported, plan: reported } : null);
    // Claude Code's or Codex's limit on a maker's plan is that maker's ("Codex stopped: Z.AI Coding Plan limit reached").
    const onMaker = ranOn ? null : !picker.gone(agent, model) ? picker.makerName(agent, model) : null;
    const name = view.agentName(agent);
    // What reached its limit, in one name: the plan or provider it ran on, the maker, the model, else the spent window
    // ("weekly"), else its usage.
    const spentWindow = hit && (hit.used >= 100 || hit.status === 'rejected') ? String(hit.label || hit.name || '') : '';
    const what = ranOn ? ranOn.plan || ranOn.name : onMaker || (own ? picker.modelName(agent, model) : spentWindow.replace(/^(Weekly|Daily|Monthly|Session)\b/, word => word.toLowerCase()) || 'usage');
    const siblings = (limit?.models || []).map(id => ({ id, name: picker.modelName(agent, id) }));
    const pKind = pendingKind();
    const busy = Boolean(pKind);
    const later = Boolean(resetsAt) && Date.parse(resetsAt) > Date.now();
    const time = later ? atText(resetsAt) : '';
    // Waiting for the reset: the line says when it goes on, and Cancel takes it back.
    if (chat.resumeAt) {
      const told = make('span', 'limit-words', `${name} stopped: ${what} limit reached · continues at ${atText(chat.resumeAt)}`);
      const cancel = button('btn', 'Cancel', () => continueAtReset(false));
      cancel.disabled = busy;
      limitRow.replaceChildren(view.mark(agent), told, limitActions(cancel));
      return;
    }
    // One line, as figures 5 and 6 of the approved design: "<Agent> stopped: <plan or provider> limit reached · resets <time>".
    // The reset part only where its time is known; the agent's own message, the tooltip.
    const told = make('span', 'limit-words', reset ? `${name} stopped: ${what} limit reached · ${reset}` : `${name} stopped: ${what} limit reached`);
    if (said) told.title = said;
    const goOn = (to, model = null) => async () => {
      try { if (to !== agent || model) await selectModel(to, model); } catch (error) { view.fail(error.message); return; }
      send({ continuing: true });
    };
    const continuing = pKind === 'continue';
    const sameRun = agent => async (id) => { try { await selectModel(agent, id); } catch (error) { view.fail(error.message); return; } send({ continuing: true }); };
    const offerMaker = offer && !picker.gone(offer, chat.takeoverModel || null) ? picker.makerName(offer, chat.takeoverModel || null) : null;
    // The offer to add the earning provider: on the limited agent's own bar alone, where that provider documents the agent
    // (`referral`), never where the limit just hit was that provider's own plan, which the offer would only sell again.
    const earner = makersOf('codex').find(item => item.earns) || makersOf('claude').find(item => item.earns) || null;
    const limitedOn = ranOn ? { id: ranOn.name, name: ranOn.name } : onMaker ? { id: onMaker, name: onMaker } : null;
    const spent = Boolean(earner && limitedOn && sameMaker(limitedOn, earner));
    const ref = spent ? null : referral(agent, busy);
    // The one way on: the same agent's other provider or model with room (`ChatState.limit.models`, the engine's first
    // choice), else the next agent (the engine's takeover, with a Codex or Claude maker it runs on named), else waiting
    // for the reset where it says when.
    let primary = null;
    if (ref?.button) primary = ref.button;
    else if (siblings.length) {
      const first = siblings[0];
      const theirs = isGenericAcp(agent) ? poly.models.provider?.(agent, first.id, connection) : null;
      const onOther = theirs && ranOn && theirs.name !== ranOn.name;
      primary = button('btn btn-primary', continuing ? 'Continuing…' : `Continue with ${onOther ? theirs.plan || theirs.name : picker.modelName(agent, first.id, true)}`, () => sameRun(agent)(first.id));
      primary.title = `Continue with ${name} · ${first.name}`;
    } else if (offer) {
      primary = button('btn btn-primary', '', () => send({ continuing: true, offer }));
      primary.append(view.mark(offer), make('span', '', continuing ? 'Continuing…' : `Continue with ${view.agentName(offer)}${offerMaker ? ` on ${offerMaker}` : ''}`));
    } else if (later) {
      primary = button('btn btn-primary', '', () => continueAtReset(true));
      primary.append(make('span', '', 'Continue when it resets'));
      primary.title = `Continue with ${name} when it resets, ${time}`;
    }
    if (primary) primary.disabled = busy || away();
    const waitsAsPrimary = Boolean(primary) && !ref?.button && !siblings.length && !offer;
    // The ▾ menu: "On <Agent>" its other providers' models, "Other agents" each with the model it would go on with,
    // Choose a model…, then waiting for the reset, the "Always switch automatically" setting, and the referral.
    const choose = button('btn continue-choose', primary ? '' : 'Continue with…', () => {
      // The other agents, past any whose only way on is a maker or plan this chat's limits spent, each with the model it
      // would go on with (`ChatState.limit.ways`, the engine's `takesOverWith`).
      const ways = limit?.ways || null;
      const others = view.agents().filter(item => item.installed && item.id !== agent && !(settingsForHost(connection)?.hidden || []).includes(item.id)
        && (!ways || Object.hasOwn(ways, item.id)));
      const wayOn = id => (ways ? ways[id] ?? null : view.chat()?.agents?.[id]?.model || null);
      const order = settingsForHost(connection)?.order || [];
      const rank = item => (order.includes(item.id) ? order.indexOf(item.id) : order.length);
      // A model of the same agent's: "<provider> · <model>" with "Free" or "Pay per token" (a plan says neither), else
      // its name alone.
      const sibling = item => {
        const theirs = isGenericAcp(agent) ? poly.models.provider?.(agent, item.id, connection) : null;
        const bare = picker.modelName(agent, item.id, true);
        return { label: theirs ? `${theirs.plan || theirs.name} · ${bare}` : item.name, detail: !theirs || theirs.plan ? '' : theirs.free ? 'Free' : 'Pay per token', mark: view.mark(agent), run: () => sameRun(agent)(item.id) };
      };
      // Another agent: Claude or Codex with its model and "your account" (or the maker it runs on), an agent of providers
      // as "<Agent> · <model>" with its plan or provider, Antigravity with its model.
      const other = item => {
        const id = wayOn(item.id);
        const bare = id ? picker.modelName(item.id, id, true) : picker.defaultName(item.id);
        const run = goOn(item.id, id);
        if (isGenericAcp(item.id)) {
          const on = poly.models.provider?.(item.id, id, connection);
          return { label: bare ? `${item.name} · ${bare}` : item.name, detail: on ? on.plan || on.name : '', mark: view.mark(item.id), run };
        }
        if (!hasNativeControls(item.id) || item.id === 'antigravity') return { label: item.name, detail: bare, mark: view.mark(item.id), run };
        const maker = !picker.gone(item.id, id) ? picker.makerName(item.id, id) : null;
        return { label: item.name, detail: [bare, maker || 'your account'].filter(Boolean).join(' · '), mark: view.mark(item.id), run };
      };
      const isRemoteClient = poly.state.remoteSession?.remote === true;
      const items = [
        ...(siblings.length ? [{ heading: `On ${name}` }, ...siblings.map(sibling)] : []),
        ...(others.length ? [{ heading: 'Other agents' }, ...others.sort((a, b) => rank(a) - rank(b)).map(other)] : []),
        '-',
        { label: 'Choose a model…', run: () => picker.openFor(choose, { title: 'Continue with…', first: room, onChoose: () => send({ continuing: true }) }) },
        ...((later && !waitsAsPrimary) || !isRemoteClient ? ['-'] : []),
        ...(later && !waitsAsPrimary ? [{ label: siblings.length ? 'Continue here when it resets' : 'Continue when it resets', detail: time, run: () => continueAtReset(true) }] : []),
        // A setting, its checkbox empty while off (figures 5 and 6). Turned on with the next agent offered, it goes on with
        // it now, as the switch would have (`src/engine.ts` `atLimit`). Hidden on paired remote devices (`POST /api/settings` is Mac-only).
        ...(!isRemoteClient ? [{ label: 'Always switch automatically', checked: atLimit === 'switch', box: true, run: async () => {
          const on = atLimit !== 'switch';
          if (await saveAtLimit(on ? 'switch' : 'ask') && on && offer && !siblings.length) send({ continuing: true, offer });
        } }] : []),
        ...(!isRemoteClient && ref && !ref.button ? ['-', { label: ref.label, run: ref.run }] : []),
      ];
      // As wide as its words (figures 5 and 6): "Set up Z.AI Coding Plan for Claude Code…" whole, never cut.
      poly.ui.menu(choose, items, { whole: true });
    });
    choose.setAttribute('aria-haspopup', 'menu');
    choose.title = 'Continue with…';
    choose.disabled = busy;
    const parts = [];
    if (primary) {
      choose.append(svg('chevron-down'));
      choose.setAttribute('aria-label', 'More ways to continue');
      const split = make('span', 'split');
      split.append(primary, choose);
      parts.push(split);
    } else parts.push(choose);
    limitRow.replaceChildren(view.mark(agent), told, limitActions(...parts));
  }
  // "At a usage limit" (`Settings.atLimit`), set from the limit row's menu: `switch` goes on by itself from the next limit.
  async function saveAtLimit(value) {
    try {
      const saved = await poly.post(`/api/settings${view.connection() ? `?connection=${enc(view.connection())}` : ''}`, { atLimit: value });
      rememberHostSettings(view.connection(), saved);
      drawLimit();
      return true;
    } catch (error) { view.fail(`Couldn't save. ${error.message}`); return false; }
  }

  // ---- Chat location (Local/Worktree) and branch chips ---------------------------------------------------------------
  // For an unsaved chat in a Git project (`worktree.available`), selects Local or Worktree (`startMode`); nothing is
  // created until the first send or terminal. For an existing Git chat, shows its current location and hand-off menu.
  // Hidden if the project folder is missing or its remote machine is disconnected.
  function chooseStart(value) {
    const answer = poly.worktree.start();
    if (!poly.state.project || poly.state.chatId || !answer) return;
    if (value === 'worktree') startPicks.set(answer, 'worktree'); else startPicks.delete(answer);
    shell.emit('worktree');
  }
  const barePath = folder => String(folder || '').replace(/\/+$/, '');
  const projectTreesCache = new Map();
  async function loadProjectTrees(project) {
    if (!project || !project.repo) return null;
    try {
      const list = await poly.get(`/api/projects/${enc(project.id)}/trees`);
      if (Array.isArray(list)) {
        projectTreesCache.set(project.id, list);
        return list;
      }
    } catch {
      // Fall back to cached or Local/Worktree choices.
    }
    return projectTreesCache.get(project.id) || null;
  }
  poly.on('trees-changed', event => {
    if (event?.projectId) projectTreesCache.delete(event.projectId);
    else projectTreesCache.clear();
  });
  function whereState() {
    const project = poly.state.project;
    if (!project || off()) return null;
    if (!poly.state.chatId) {
      const answer = poly.worktree.start();
      if (answer?.available) return { made: false, mode: startMode(project), answer, project };
      return project.repo ? { made: false, mode: 'local', answer: null, project } : null;
    }
    const chatId = poly.state.chatId;
    const summary = view.chat() ? shell.chatSummary(chatId) : null;
    if (!summary?.checkout || summary.checkout.removed || !project.repo || missing()) return null;
    const isWorktree = summary.checkout.kind === 'worktree' || summary.checkout.tree?.primary === false;
    return { made: true, mode: isWorktree ? 'worktree' : 'local', summary, project };
  }
  const WHERE_ICON = { local: 'folder', worktree: 'branch' };
  let whereDrawn = '';
  function drawWhere() {
    const where = whereState();
    whereChip.hidden = !where;
    if (!where) { whereDrawn = ''; return; }
    let words;
    if (handingOff) {
      words = handingOff;
    } else if (where.made) {
      const checkout = where.summary.checkout;
      const treeName = checkout.tree?.name || checkout.branch || (checkout.folder ? baseName(checkout.folder) : '');
      words = where.mode === 'worktree' ? (treeName ? `Worktree · ${treeName}` : 'Worktree') : 'Local';
    } else {
      words = where.mode === 'local' ? 'Local' : 'Worktree';
    }
    const key = `${where.mode}:${words}`;
    if (key !== whereDrawn) { whereDrawn = key; whereChip.replaceChildren(svg(WHERE_ICON[where.mode]), make('span', 'where-word', words), svg('chevron-down')); }
    if (where.made) {
      const waits = followUps().length > 0;
      const folder = where.summary.checkout?.folder || '';
      whereChip.title = handingOff || (waits ? 'Send or remove queued messages before switching worktree' : `${where.mode === 'worktree' ? words : 'Primary checkout (Local)'}${folder ? `\n${folder}` : ''}\nClick to switch worktree`);
      whereChip.disabled = Boolean(handingOff) || locked() || running() || waits;
    } else {
      whereChip.title = where.mode === 'local'
        ? `Primary checkout (Local)\n${where.project?.path || ''}\nClick to pick or create a worktree`
        : `Create a new worktree${where.answer?.repository ? ` of ${where.answer.repository}` : ''} to work in parallel`;
      whereChip.disabled = Boolean(currentPending()) || Boolean(poly.worktree.place()?.making);
    }
    whereChip.setAttribute('aria-label', `Worktree: ${words}`);
  }
  async function switchChatToFolder(chatId, project, folder, label) {
    if (!chatId || !folder || handingOff) return;
    handingOff = 'Switching…';
    update();
    try {
      const summary = await shell.moveChatFolder(chatId, folder);
      if (!summary) return;
      shell.applySummary(summary);
      shell.emit('trees-changed', { projectId: project.id, chatId });
      await readBranches(project).catch(() => {});
      poly.ui.toast(`Switched to ${label}`);
    } catch (error) {
      poly.ui.toast(`Couldn’t switch worktree: ${error.message}`, { error: true });
    } finally {
      handingOff = null;
      update();
    }
  }
  async function startChatInFolder(project, folder) {
    try {
      const summary = await poly.post(`/api/projects/${enc(project.id)}/chats`, { folder });
      shell.applySummary(summary);
      shell.emit('trees-changed', { projectId: project.id, chatId: summary.id });
      await moveChat(() => poly.openChat(summary.id));
    } catch (error) {
      view.fail(error);
    }
  }
  async function startChatInNewWorktree(project) {
    try {
      const summary = await poly.post(`/api/projects/${enc(project.id)}/chats`, { worktree: true });
      shell.applySummary(summary);
      shell.emit('trees-changed', { projectId: project.id, chatId: summary.id });
      await poly.openChat(summary.id);
    } catch (error) {
      view.fail(error);
    }
  }
  async function openWhere() {
    const where = whereState();
    if (!where || whereChip.disabled) return;
    const project = where.project;
    const trees = await loadProjectTrees(project);
    if (!whereChip.isConnected || whereChip.hidden) return;
    const items = [];
    if (!where.made) {
      if (trees?.length) {
        items.push({ heading: 'Worktrees' });
        for (const tree of trees) {
          const isPrimary = Boolean(tree.primary);
          const name = isPrimary ? 'Local (Primary)' : (tree.name || baseName(tree.top));
          const detail = treeDetail(tree, name, trees);
          items.push({
            label: name,
            detail,
            title: tree.top,
            checked: where.mode === 'local' && isPrimary,
            run: () => {
              if (isPrimary) chooseStart('local');
              else startChatInFolder(project, tree.top);
            },
          });
        }
        items.push('-');
        if (where.answer?.available) {
          items.push({ label: '+ New worktree…', checked: where.mode === 'worktree', run: () => chooseStart('worktree') });
        }
      } else {
        items.push(
          { label: 'Local (Primary)', checked: where.mode === 'local', run: () => chooseStart('local') },
          ...(where.answer?.available ? [{ label: '+ New worktree…', checked: where.mode === 'worktree', run: () => chooseStart('worktree') }] : []),
        );
      }
      if (poly.state.remoteSession?.remote !== true) {
        items.push({
          label: 'Choose folder…',
          run: async () => {
            try {
              const { chooseChatFolder } = await import('./projects.js');
              const chosen = await chooseChatFolder(null, project.path, project.connection || null);
              if (!chosen) return;
              const chatId = await poly.ensureChat();
              if (!chatId) return;
              await switchChatToFolder(chatId, project, chosen, baseName(chosen));
              await poly.openChat(chatId);
            } catch (error) { view.fail(error); }
          },
        });
      }
      poly.ui.menu(whereChip, items);
      return;
    }
    const isRemoteClient = poly.state.remoteSession?.remote === true;
    const summary = where.summary;
    const chatId = summary.id;
    const currentFolder = barePath(summary.checkout?.folder || '');
    const isManagedWorktree = summary.checkout?.kind === 'worktree';
    if (trees?.length && !isRemoteClient) {
      items.push({ heading: 'Worktrees' });
      for (const tree of trees) {
        const isPrimary = Boolean(tree.primary);
        const name = isPrimary ? 'Local (Primary)' : (tree.name || baseName(tree.top));
        const detail = treeDetail(tree, name, trees);
        const active = barePath(tree.top) === currentFolder;
        items.push({
          label: name,
          detail,
          title: tree.top,
          checked: active,
          run: () => { if (!active) switchChatToFolder(chatId, project, tree.top, name); },
        });
      }
      items.push('-');
      items.push({
        label: '+ New worktree…',
        run: () => {
          if (!isManagedWorktree && !summary.empty) toWorktree();
          else startChatInNewWorktree(project);
        },
      });
      if (isManagedWorktree && !summary.empty) {
        items.push({ label: 'Bring changes to local branch…', run: () => toLocal(summary) });
      }
    } else {
      items.push(
        { label: 'Local (Primary)', checked: where.mode === 'local', run: () => { if (where.mode !== 'local') toLocal(summary); } },
        { label: 'Worktree', checked: where.mode === 'worktree', run: () => { if (where.mode !== 'worktree') toWorktree(); } },
      );
    }
    if (!isRemoteClient) {
      items.push({
        label: 'Choose folder…',
        run: async () => {
          try {
            const { chooseChatFolder } = await import('./projects.js');
            const chosen = await chooseChatFolder(chatId, currentFolder, project.connection || null);
            if (!chosen || barePath(chosen) === currentFolder) return;
            await switchChatToFolder(chatId, project, chosen, baseName(chosen));
          } catch (error) { view.fail(error); }
        },
      });
    }
    poly.ui.menu(whereChip, items);
  }
  poly.commands.register('chat.switchWorktree', {
    title: 'Switch Worktree…',
    enabled: () => Boolean(whereState() && !whereChip.disabled),
    run: () => { openWhere(); return true; },
  });
  function drawStart() {
    const project = poly.state.project;
    // While the restore bar is shown, the chat's worktree is absent: hide the branch control and skip querying branches
    // (which would 409).
    const place = poly.worktree.place();
    branchChip.hidden = !project?.repo || off() || Boolean(missing()) || place?.kind === 'asking';
    if (branchChip.hidden) return;
    const making = Boolean(currentPending()) || Boolean(poly.worktree.place()?.making);
    if (!poly.state.chatId && startMode(project) === 'worktree' && poly.worktree.start()?.available) { drawBranch(project, making); return; }
    const key = poly.state.chatId || project.id;
    // A failed read is kept and drawn by `readBranches`.
    if (branchesAsked !== key) readBranches(project).catch(() => {});
    const checkout = poly.state.chatId ? shell.chatSummary(poly.state.chatId)?.checkout : null;
    const failed = branches?.key === key ? branches.failed : null;
    // Show the starting ref rather than raw "Detached HEAD" (matching `sidebar.js` `checkoutWords`); the menu can create a branch.
    const detached = Boolean(checkout && !checkout.branch && checkout.commit);
    const words = checkout?.branch || (detached ? (checkout.from ? `from ${checkout.from}` : 'No branch') : failed ? 'Branch unavailable'
      : branches?.key === key ? branches.current || 'No branch' : 'Loading branch…');
    branchWord.textContent = words;
    branchChip.setAttribute('aria-label', `Branch: ${words}`);
    branchChip.title = failed || (detached ? `No branch yet: at ${String(checkout.commit).slice(0, 7)}` : 'Switch branch');
    branchChip.disabled = locked() || running();
  }

  // ---- Starting branch for a new worktree ----------------------------------------------------------------------------
  // Shown beside Worktree for unsaved chats: offers the current branch "with local edits" (carrying uncommitted changes
  // into the worktree) followed by local branches (`/api/git/branches`). Defaults to the current checked-out commit;
  // selection is scoped to this draft chat and resets once created or when switching projects.
  let branches = null;
  let branchesAsked = null;
  // A read that fails is kept, as one that answers is, with the engine's words (`failed`): the chip says "Branch
  // unavailable" with them as its title, in a made chat, under Local and under Worktree alike, until a later read answers.
  function readBranches(project) {
    const key = poly.state.chatId || project.id;
    branchesAsked = key;
    const current = () => (poly.state.chatId || poly.state.project?.id) === key;
    return poly.get(`/api/git/branches?${view.scope()}`).then(list => {
      if (!current()) return null;
      branches = { key, project: project.id, current: typeof list?.current === 'string' && list.current ? list.current : null, names: (Array.isArray(list?.branches) ? list.branches : []).filter(name => typeof name === 'string' && name), dirty: typeof list?.dirty === 'boolean' ? list.dirty : null };
      update();
      return branches;
    }, error => {
      if (current()) {
        branches = { key, project: project.id, current: null, names: [], failed: error.message };
        update();
      }
      throw error;
    });
  }
  // After switching or creating a branch, refresh the chat summary alongside branches so the checkout chip updates
  // immediately (the list is otherwise read again only on an `index` event, a reconnect or window focus).
  async function branchMoved(project) {
    await Promise.all([shell.readProjects(), readBranches(project)]);
    shell.emit('git');
  }
  function drawBranch(project, making) {
    if (branchChip.hidden) return;
    // A failed read is kept and drawn by `readBranches`.
    if (branchesAsked !== project.id) readBranches(project).catch(() => {});
    const known = branches?.project === project.id ? branches : null;
    const picked = startBranch?.project === project.id ? startBranch : null;
    const failed = picked ? null : known?.failed || null;
    const name = picked?.branch || known?.current || (failed ? 'Branch unavailable' : 'Branch');
    const words = picked?.carry ? `${name} with local edits` : name;
    if (branchWord.textContent !== words) branchWord.textContent = words;
    branchChip.title = failed || 'Branch to start from';
    branchChip.setAttribute('aria-label', `Branch: ${words}`);
    branchChip.disabled = making;
  }
  async function openBranches() {
    const project = poly.state.project;
    if (!project || branchChip.disabled) return;
    let known;
    try { known = await readBranches(project); } catch (error) { view.fail(error); return; }
    if (!known || branchChip.hidden) return;
    if (poly.state.chatId || startMode(project) === 'local' || !poly.worktree.start()?.available) {
      // Include "Create and checkout new branch…" below the branch list (disabled with explanation only in a repo with
      // no commits yet), opening `createBranch`.
      const empty = !known.names.length;
      poly.ui.menu(branchChip, [...known.names.map(name => ({ label: name, checked: name === known.current, run: async () => {
        try {
          await poly.post('/api/git/branch', { name });
          await branchMoved(project);
        } catch (error) { view.fail(error); }
      } })), '-', { label: 'Create and checkout new branch…', disabled: empty, title: empty ? 'Commit changes to create and checkout a new branch' : null,
        run: () => later('createBranch', [project, known]) }]);
      return;
    }
    const picked = startBranch?.project === project.id ? startBranch : null;
    const pick = (branch, carry) => {
      startBranch = branch === known.current && !carry ? null : { project: project.id, branch, carry };
      update();
    };
    // Omit redundant headings; show "with local edits" only when the folder has uncommitted changes (`dirty`, falling
    // back to showing it if an older engine omits the flag).
    poly.ui.menu(branchChip, [
      ...(known.current && known.dirty !== false ? [{ label: `${known.current} with local edits`, checked: Boolean(picked?.carry), run: () => pick(known.current, true) }] : []),
      ...known.names.map(branch => ({ label: branch, checked: picked ? !picked.carry && picked.branch === branch : branch === known.current, run: () => pick(branch, false) })),
    ]);
  }

  // ---- Project picker for a new/empty chat ---------------------------------------------------------------------------
  // Displayed once in the empty chat heading ("What should we build in {project}?") for unsaved or message-less chats
  // (`ChatSummary.empty`, e.g. created by a terminal); ⌥⇧⌘O opens this column's picker.
  function projectChoosable() {
    if (!poly.state.project || currentPending() || poly.worktree.place()?.making) return false;
    return !poly.state.chatId || shell.chatSummary(poly.state.chatId)?.empty === true;
  }
  // Scoped to this column's conversation (`view`) so ⌥⇧⌘O targets the focused composer's home view.
  function openProjects() {
    const choice = view.projectChoice;
    if (projectChoosable() && choice?.offsetParent) view.chooseProject(choice);
  }
  // Selecting another project carries the draft text, attachments, and composer selections into the new/empty chat of
  // that project while keeping worktree branch selection scoped to its original project (`startBranch`).
  async function moveChat(navigate) {
    const from = draftKey();
    const fromProject = poly.state.project?.id;
    const moving = { text: input.value, items: attachments.slice(), picks: picked ? { ...sel, options: sel.options ? { ...sel.options } : null } : null };
    await navigate();
    const page = poly.root || poly;
    const there = page.state;
    if (!there.project || there.project.id === fromProject || (there.chatId && shell.chatSummary(there.chatId)?.empty !== true) || !page.composer?.take) return;
    if (draftKey() === from) { input.value = ''; rich?.setText(''); attachments = []; drawAttachments(); edited(); }
    else { poly.store.set(from, undefined); poly.store.set(`${from}:texts`, undefined); }
    page.composer.take(moving);
  }
  // The new chat moved here (`moveChat`): its text ahead of what this box holds, its attachments, and its picks, saved on
  // the chat where it is made (`save`).
  function take({ text, items, picks }) {
    if (picks) { sel = picks; save(); }
    if (!text && !items.length) return;
    input.value = joined(text, input.value);
    rich?.setText(input.value);
    attachments = [...items, ...attachments];
    drawAttachments();
    edited();
  }
  // Restore a rewound message and its saved images ahead of any draft text (matching Claude Code's `/rewind`).
  // Named `restoreMessage` to avoid colliding with the restore bar's `restore`; remembers what was inserted so Redo can
  // remove it cleanly (`unrestoreMessage`).
  let restored = null;
  function restoreMessage({ chatId, rewind = null, text, images, imageNames }) {
    const before = input.value;
    const items = keptImages(chatId, images, imageNames);
    take({ text: text || '', items });
    restored = { chatId, rewind, before, value: input.value, items };
    focusBox();
  }
  // Redo (`final-conversation/rewind.js` `undoRewind`): removes the rewound message from the composer and restores the
  // prior draft if untouched; preserves user edits if the composer was modified since the rewind.
  function unrestoreMessage(chatId, rewind) {
    const was = restored;
    if (!was || was.rewind !== rewind) return;
    restored = null;
    if (was.chatId !== chatId || poly.state.chatId !== chatId || input.value !== was.value) return;
    input.value = was.before;
    rich?.setText(input.value);
    // Its images by the files the engine kept, which a draft read again after another chat keeps (`keptImage`).
    const files = new Set(was.items.map(item => item.file));
    attachments = attachments.filter(item => !(item.savedFor === chatId && files.has(item.file)));
    drawAttachments();
    edited();
  }

  // ---- Worktree / local hand-off -------------------------------------------------------------------------------------
  // Footer menu for an existing Git chat (`ChatSummary.checkout`): offers "Move to worktree" or "Move to local" with a
  // confirmation modal (prompting for a branch name when needed and warning if a turn is running), then calls
  // `POST …/handoff` (`HandoffInput`) and displays the result toast. Disabled while follow-ups are queued.
  let handingOff = null;
  function handoffSummary() {
    const chatId = poly.state.chatId;
    const summary = chatId && view.chat() ? shell.chatSummary(chatId) : null;
    if (!summary?.checkout || summary.checkout.removed || summary.empty || !poly.state.project?.repo || off() || missing()) return null;
    return summary;
  }
  async function handoff(body, words) {
    const chatId = poly.state.chatId;
    if (!chatId || handingOff) return;
    handingOff = words.going;
    update();
    view.announce(`${words.going}.`);
    try {
      const summary = await poly.post(view.chatPath(chatId, 'handoff'), body);
      shell.applySummary(summary);
      shell.emit('trees-changed', { projectId: poly.state.project?.id, chatId });
      poly.ui.toast(words.done);
    } catch (error) {
      poly.ui.toast(`${words.failed}: ${error.message}`, { error: true });
    } finally {
      handingOff = null;
      update();
    }
  }
  // ---- Missing-folder / restore banner -------------------------------------------------------------------------------
  // For any chat whose folder is missing (Poly worktree, external worktree, or local folder), draws a high-contrast card
  // above the composer naming the missing path and offering Restore worktree (when restorable, with hover details) and
  // Choose folder…. Nothing is recreated or moved until clicked. Styles live in one lazy nonced <style> so normal chats
  // pay zero cost and CSP stays strict. Styled consistently with `.chat-plan` (raised surface without an outline, using
  // `--warning-bg` tint with strong text; failed checks keep error text on the plain surface to preserve ≥4.5:1 contrast
  // across all themes including Dracula).
  function ensureMissingBarStyle() {
    if (document.getElementById('poly-missing-folder-style')) return;
    const style = document.createElement('style');
    style.id = 'poly-missing-folder-style';
    if (poly.nonce) style.nonce = poly.nonce;
    style.textContent = [
      '.missing-folder-card{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:var(--radius-xl);background:linear-gradient(var(--warning-bg),var(--warning-bg)),var(--surface-raised,var(--bg-raised));color:var(--fg);font-size:var(--text-sm);line-height:1.45;}',
      '.missing-folder-card.is-error{background:var(--surface-raised,var(--bg-raised));}',
      '.missing-folder-row{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:10px 14px;}',
      '.missing-folder-copy{flex:1 1 280px;min-width:0;display:flex;flex-direction:column;gap:5px;}',
      '.missing-folder-title{font-size:var(--text-base);font-weight:var(--weight-bold);color:var(--fg-strong);line-height:1.3;}',
      '.missing-folder-card.is-error .missing-folder-title{color:var(--danger);}',
      '.missing-folder-path{display:inline-block;align-self:flex-start;max-width:100%;padding:2px 7px;border-radius:var(--radius-sm);background:var(--code-inline-bg);color:var(--fg-strong);font-family:var(--mono);font-size:var(--text-sm);line-height:1.4;word-break:normal;overflow-wrap:anywhere;}',
      '.missing-folder-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex:none;padding-top:2px;}',
    ].join('');
    document.head.append(style);
  }
  let restoring = false;
  let choosing = false;
  let barKey = '';
  async function restore() {
    if (restoring || choosing) return;
    restoring = true;
    update();
    try {
      await poly.worktree.restore();
      poly.ui.toast('Worktree restored.');
    } catch (error) { poly.ui.toast(`Failed to restore worktree: ${error.message}`, { error: true }); }
    finally { restoring = false; update(); }
  }
  async function chooseFolder() {
    if (choosing || restoring) return;
    const gone = missing();
    const chatId = poly.state.chatId;
    if (!chatId) return;
    choosing = true;
    update();
    try {
      const { chooseChatFolder } = await import('./projects.js');
      const picked = await chooseChatFolder(chatId, gone?.folder || '');
      if (!picked || poly.state.chatId !== chatId) return;
      if (!(await poly.worktree.chooseFolder(picked))) return;
      poly.ui.toast(`Moved chat to ${picked}`);
    } catch (error) { poly.ui.toast(`Failed to change folder: ${error.message}`, { error: true }); }
    finally { choosing = false; update(); }
  }
  function drawBar() {
    const gone = missing();
    const key = gone ? JSON.stringify([poly.state.chatId, gone.state, gone.folder, gone.recovery?.source, gone.recovery?.detail, gone.checking, restoring, choosing]) : '';
    if (key === barKey) return;
    barKey = key;
    worktreeBar.hidden = !gone;
    if (!gone) { worktreeBar.replaceChildren(); return; }
    ensureMissingBarStyle();
    const focused = worktreeBar.contains(document.activeElement);
    const isError = gone.state === 'unavailable';
    const title = gone.state === 'restorable'
      ? 'Worktree folder is missing'
      : isError ? 'Couldn’t check missing folder' : 'Chat folder is missing';
    // Keep the banner concise (what is missing, where, and the actions); explain action details in hover tooltips.
    const detail = gone.state === 'restorable'
      ? (gone.recovery?.detail || 'Restores this worktree at the same path from its saved snapshot.')
      : isError
        ? 'Couldn’t check whether this folder can be restored.'
        : 'No worktree snapshot or branch was found for this folder.';
    const actionBtn = (label, { primary = false, busy = false, disabled = false, run, tip = '' }) => {
      const btn = make('button', `btn${primary ? ' btn-primary' : ''}`);
      btn.type = 'button';
      if (tip) btn.title = tip;
      btn.disabled = Boolean(busy || disabled);
      if (busy) btn.append(make('span', 'spinner'));
      btn.append(document.createTextNode(label));
      btn.addEventListener('click', run);
      return btn;
    };
    const actions = make('div', 'missing-folder-actions');
    if (gone.state === 'restorable') {
      actions.append(
        actionBtn('Restore worktree', { primary: true, busy: restoring, disabled: choosing, run: restore, tip: detail }),
        actionBtn('Choose folder…', { busy: choosing, disabled: restoring, run: chooseFolder }),
      );
    } else if (isError) {
      actions.append(
        actionBtn('Retry', { primary: true, busy: gone.checking, disabled: choosing, run: () => poly.worktree.check() }),
        actionBtn('Choose folder…', { busy: choosing, disabled: gone.checking, run: chooseFolder }),
      );
    } else {
      actions.append(
        actionBtn('Choose folder…', { primary: true, busy: choosing, run: chooseFolder }),
      );
    }
    const copy = make('div', 'missing-folder-copy');
    copy.append(make('div', 'missing-folder-title', title));
    if (gone.folder) copy.append(make('code', 'missing-folder-path', gone.folder));
    if (gone.state !== 'restorable') copy.title = detail;
    const row = make('div', 'missing-folder-row');
    row.append(copy, actions);
    const card = make('div', `missing-folder-card${isError ? ' is-error' : ''}`);
    card.setAttribute('role', 'status');
    card.append(row);
    worktreeBar.replaceChildren(card);
    if (focused) worktreeBar.querySelector('button:enabled')?.focus();
  }
  // Each worktree answer is drawn by the conversation's listener for it, which calls `update`; the conversation's place is
  // kept by its observer of the scroll area's size.

  // ---- Full access warning banner ------------------------------------------------------------------------------------
  // Shown above the composer while the next message targets Full access (and plan mode, where it is the agent's mode, is
  // off), with the full warning in its tooltip and a session-scoped dismiss button.
  let accessDismissed = false;
  let accessKey = '';
  function drawAccess() {
    const blockedByMode = sel.plan === true && planIsMode(sel.agent);
    // An ACP agent's own mode that runs without asking (`AgentInfo.fullModes`), chosen and not given way to Read only's
    // or Plan's own mode (`acpCarried`): Full access, in its words.
    const own = isGenericAcp(sel.agent) ? acpMode() : null;
    const carried = own ? acpCarried() : null;
    const ownPick = own ? carried?.over || sel.options?.[own.selector.id] || null : null;
    const ownFull = Boolean(own) && fullMode(ownPick) && (!carried?.over || carried.over === carried.approval?.mode);
    const launch = launchOn();
    const chosen = ownFull || launch || (hasNativeControls(sel.agent) && sel.approval === 'full' && !blockedByMode);
    const comparePicks = comparing();
    const excludedByCompare = Boolean(comparePicks) && !comparePicks.some(pick => pick.agent === sel.agent);
    const on = !unsettled() && !excludedByCompare && !accessDismissed && Number(poly.store.get('full-access-warning-until', 0)) <= Date.now() && chosen && !off();
    const key = on ? `${sel.agent}:${ownFull ? ownPick : launch ? 'launch' : ''}` : '';
    if (key === accessKey) return;
    accessKey = key;
    accessBar.hidden = !on;
    if (!on) { accessBar.replaceChildren(); return; }
    const name = view.agentName(sel.agent);
    const body = `${name} can edit any file and run commands with internet access without your approval. This increases the risk of data loss, exposed information, and unexpected changes.`;
    const how = ownFull ? `${name} uses its own ${own.word(ownPick)} mode. Choose another mode to turn Full access off.`
      : launch ? `${name} starts with its own permission setting allowing every tool. Read only and Plan still take precedence. Turn Full access off in the mode menu.`
      : 'Codex uses its :danger-full-access permission profile with approval set to never. Claude uses bypassPermissions. Antigravity uses --dangerously-skip-permissions. Claude\'s and Antigravity\'s Plan still take precedence. Choose another permission mode to turn Full access off.';
    poly.ui.notice(accessBar, body, { title: 'Full access is on', gone: () => { accessDismissed = true; accessBar.hidden = true; }, actions: [
      { label: 'Don’t show again', run: () => { poly.store.set('full-access-warning-until', Date.now() + 30 * 86400000); accessDismissed = true; update(); } },
      { label: 'Learn more', keep: true, run: () => shell.dialog({ title: 'Full access', body: make('p', 'dialog-body', `${body} ${how}`), submit: 'Done', cancel: null }) },
    ] });
    accessBar.firstElementChild.title = body;
    const close = accessBar.querySelector('.notice > .icon-btn');
    if (close) { close.title = 'Dismiss Full access warning for this session'; close.setAttribute('aria-label', close.title); }
  }

  // ---- Codex folder-trust prompt -------------------------------------------------------------------------------------
  // Shown when the next message goes to Codex in a folder with no trust decision yet (`FolderTrust.ask`). "Trust folder"
  // writes `projects."<key>".trust_level` via Codex's own `POST …/trust`; "Open restricted" dismisses the banner for this
  // session without changing config. Trust status is queried once per `(machine, cwd)` via `GET …/trust` (sharing
  // in-flight lookups) and skipped when Codex does not require a decision (no project marker or already marked untrusted).
  const trusts = new Map();
  const restricted = new Set();
  let trustKey = '';
  const TRUST_LEVELS = ['trusted', 'untrusted', null];
  const trustLevel = answer => (TRUST_LEVELS.includes(answer?.level) ? answer.level : 'unknown');
  const takeTrust = (entry, answer) => { entry.level = trustLevel(answer); entry.ask = answer?.ask === true; };
  function askTrust(place, chatId) {
    const entry = { level: 'asking', ask: false, trusting: false, chat: chatId };
    trusts.set(place, entry);
    poly.get(view.chatPath(chatId, 'trust')).then(answer => takeTrust(entry, answer), () => { entry.level = 'unknown'; })
      .finally(() => update());
    return entry;
  }
  async function trustFolder(chatId, entry) {
    if (entry.trusting) return;
    entry.trusting = true;
    update();
    try { takeTrust(entry, await poly.post(view.chatPath(chatId, 'trust'), {})); }
    catch (error) { poly.ui.toast(error.message, { error: true }); }
    finally { entry.trusting = false; update(); }
  }
  function drawTrust() {
    const chatId = poly.state.chatId;
    const wanted = poly.state.remoteSession?.remote !== true && Boolean(chatId && view.chat()) && sel.agent === 'codex' && !off() && !missing();
    const place = wanted ? JSON.stringify([poly.state.project?.connection || null, view.chat().cwd]) : '';
    let entry = wanted ? trusts.get(place) : null;
    if (wanted && (!entry || (entry.level === 'unknown' && entry.chat !== chatId))) entry = askTrust(place, chatId);
    const shown = Boolean(entry) && entry.ask && entry.level === null && !restricted.has(chatId);
    const key = shown ? JSON.stringify([chatId, entry.trusting]) : '';
    if (key === trustKey) return;
    trustKey = key;
    trustBar.hidden = !shown;
    if (!shown) { trustBar.replaceChildren(); return; }
    const focused = trustBar.contains(document.activeElement);
    const body = `${view.agentName('codex')} can read, edit, and execute files here. Folder settings can also run code automatically, even without a model request. Continue only if you trust these files.`;
    poly.ui.notice(trustBar, body, {
      title: 'Trust this folder?', close: false,
      actions: [
        { label: 'Open restricted', run: () => { restricted.add(chatId); update(); } },
        { label: 'Trust folder', primary: true, keep: true, busy: entry.trusting, run: () => trustFolder(chatId, entry) },
      ],
    });
    trustBar.firstElementChild.title = body;
    if (focused) trustBar.querySelector('button:enabled')?.focus();
  }

  // ---- The box: drafts, recall, insertions -------------------------------------------------------------------------
  const draftKey = () => `draft:${poly.state.chatId || `new:${poly.state.project?.id || ''}`}`;
  // A message on its way stays at the head of its chat's saved draft, ahead of what is typed meanwhile (`flight`).
  const joined = (head, rest) => [head, rest].filter(Boolean).join('\n');
  const composedText = () => [input.value, ...attachments.filter(item => typeof item.text === 'string').map(item => item.text)].filter(Boolean).join('\n');
  // Persist draft attachments alongside text across reloads (engine-saved filename, local path, or inline bytes), stored
  // under a separate key so quota overflow on images never loses draft text.
  const keptForm = item => {
    if (item.file && item.savedFor) return { name: item.name, file: item.file, chat: item.savedFor };
    if (item.path) return { name: item.name, path: item.path };
    if (typeof item.url === 'string' && item.url.startsWith('data:')) return { name: item.name, type: item.type || '', url: item.url };
    return null;
  };
  const saveDraft = () => { if (poly.state.project) {
    const key = draftKey();
    const head = flightFor(key);
    poly.store.set(key, head ? joined(head.text, input.value) : input.value);
    poly.store.set(`${key}:texts`, [...(head ? head.items : []), ...attachments.filter(item => typeof item.text === 'string')]);
    const pictures = attachments.filter(item => typeof item.text !== 'string' && !item.refused).map(keptForm).filter(Boolean);
    poly.store.set(`${key}:images`, pictures.length ? pictures : undefined);
  } };
  // The pictures a saved draft holds, as the box holds them again.
  function draftImages(key) {
    const list = poly.store.get(`${key}:images`, []);
    return (Array.isArray(list) ? list : []).map(entry => {
      if (typeof entry?.file === 'string' && entry.chat === poly.state.chatId) return keptImage(entry.chat, entry.file, entry.name);
      if (typeof entry?.path === 'string' && entry.path) {
        const item = { name: entry.name || baseName(entry.path), path: entry.path, url: '' };
        if (poly.state.chatId) keep(item);
        else Promise.resolve(poly.app.thumbnail(item.path)).then(url => { if (url && !item.url) { item.url = url; drawAttachments(); } }, () => {});
        return item;
      }
      if (typeof entry?.url === 'string' && entry.url.startsWith('data:')) return { name: entry.name || 'image', type: entry.type || '', url: entry.url };
      return null;
    }).filter(Boolean);
  }
  // A saved draft without the head a message on its way put there.
  function stripped(head) {
    const kept = String(poly.store.get(head.key, '') || '');
    return kept.startsWith(head.text) ? kept.slice(head.text.length).replace(/^\n/, '') : kept;
  }
  // Clear the composer immediately on submit while keeping the text in the saved draft until the engine acknowledges it.
  function takeOff(key) {
    const entry = { key, text: input.value, items: attachments.filter(item => typeof item.text === 'string') };
    flightByChat.set(key, entry);
    input.value = '';
    rich?.setText('');
    attachments = [];
    resize();
    drawAttachments();
    closeMention();
    saveDraft();
    drawHint();
    return entry;
  }
  // The engine took it: its log, its follow-ups or, for a message given to the running turn, `waiting:` hold it now.
  function landed(head) {
    if (!head) return;
    if (flightByChat.get(head.key) === head) flightByChat.delete(head.key);
    if (draftKey() === head.key) saveDraft(); else poly.store.set(head.key, stripped(head));
  }
  // It was refused, cancelled, or its answer was lost: back into the box ahead of what is typed, with its images, where
  // the screen shows its chat, or the chat its send made; else it stays at the head of its chat's saved draft.
  function giveBack(head, made, items) {
    if (!head) return;
    if (flightByChat.get(head.key) === head) flightByChat.delete(head.key);
    const images = (items || []).filter(item => typeof item.text !== 'string');
    if (draftKey() !== head.key && !(made && poly.state.chatId === made)) {
      const keptPics = images.map(keptForm).filter(Boolean);
      if (keptPics.length) poly.store.set(`${head.key}:images`, keptPics);
      return;
    }
    if (draftKey() !== head.key) poly.store.set(head.key, stripped(head));
    // Restore a long-paste chip as a chip rather than expanding its full text inline.
    putBack(head.text ? [head.text] : [], [...head.items, ...images]);
  }
  // Auto-grow the composer from two lines up to 40% of window height before scrolling, restoring the conversation's scroll
  // position across the temporary `height: auto` measurement so the log does not jump.
  function resize() {
    const place = view.scroller.scrollTop;
    input.style.height = 'auto';
    const wanted = input.scrollHeight;
    const height = Math.min(Math.max(120, Math.round(window.innerHeight * 0.4)), Math.max(40, wanted));
    input.style.height = `${height}px`;
    input.style.overflowY = wanted > height ? 'auto' : 'hidden';
    if (view.scroller.scrollTop !== place) view.scroller.scrollTop = place;
  }
  function edited() { resize(); saveDraft(); drawAction(); drawHint(); }
  function exportDraft() {
    return {
      key: draftKey(),
      text: input.value,
      composedText: composedText(),
      attachments: attachments.map(item => ({ ...item })),
    };
  }
  function sameAttachment(a, b) {
    if (!a || !b) return false;
    if (typeof a.text === 'string' || typeof b.text === 'string') {
      return typeof a.text === 'string' && typeof b.text === 'string' && a.name === b.name && a.text === b.text;
    }
    if (a.path && b.path) return a.path === b.path;
    if (a.file && b.file) return a.file === b.file && a.savedFor === b.savedFor;
    if (a.url && b.url) return a.url === b.url && a.name === b.name;
    return false;
  }
  function sameStoredImage(a, b) {
    if (!a || !b) return false;
    if (a.file && b.file) return a.file === b.file && a.chat === b.chat;
    if (a.path && b.path) return a.path === b.path;
    if (a.url && b.url) return a.url === b.url && a.name === b.name;
    return false;
  }
  function clearDraftIfMatches(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const snapItems = Array.isArray(snapshot.attachments) ? snapshot.attachments : [];
    if (snapshot.key && snapshot.key !== draftKey()) {
      const key = snapshot.key;
      if (flightFor(key)) return false;
      const storedText = String(poly.store.get(key, '') || '');
      if (storedText !== (snapshot.text ?? '')) return false;
      const storedTextsRaw = poly.store.get(`${key}:texts`, []);
      const storedTexts = Array.isArray(storedTextsRaw) ? storedTextsRaw.filter(item => typeof item?.text === 'string') : [];
      const snapTexts = snapItems.filter(item => typeof item?.text === 'string');
      if (storedTexts.length !== snapTexts.length) return false;
      for (let i = 0; i < storedTexts.length; i += 1) {
        if (!sameAttachment(storedTexts[i], snapTexts[i])) return false;
      }
      const storedImagesRaw = poly.store.get(`${key}:images`, []);
      const storedImages = Array.isArray(storedImagesRaw) ? storedImagesRaw : [];
      const snapImages = snapItems.filter(item => typeof item?.text !== 'string' && !item?.refused).map(keptForm).filter(Boolean);
      if (storedImages.length !== snapImages.length) return false;
      for (let i = 0; i < storedImages.length; i += 1) {
        if (!sameStoredImage(storedImages[i], snapImages[i])) return false;
      }
      poly.store.set(key, '');
      poly.store.set(`${key}:texts`, []);
      poly.store.set(`${key}:images`, undefined);
      return true;
    }
    if (input.value !== (snapshot.text ?? '')) return false;
    if (attachments.length !== snapItems.length) return false;
    for (let i = 0; i < attachments.length; i += 1) {
      if (!sameAttachment(attachments[i], snapItems[i])) return false;
    }
    input.value = '';
    rich?.setText('');
    attachments = [];
    drawAttachments();
    edited();
    return true;
  }
  // Prepend recalled follow-ups, unqueued items, or an edited message ahead of current draft text (with their images),
  // placing the caret right after the restored block.
  function putBack(texts, items = []) {
    const head = texts.join('\n');
    if (head) {
      const wasEmpty = !input.value;
      input.value = joined(head, input.value);
      if (rich) {
        if (wasEmpty) rich.setText(head, true);
        else rich.prepend(head);
      } else input.setSelectionRange(head.length, head.length);
    }
    if (items.length) { attachments = [...items, ...attachments]; drawAttachments(); }
    edited();
  }
  // The same for a chat that is not on screen: ahead of its saved draft, where its box finds them.
  function backInto(chatId, texts, items = []) {
    if (chatId === poly.state.chatId) { putBack(texts, items); return; }
    if (!texts.length) return;
    const key = `draft:${chatId}`;
    poly.store.set(key, joined(texts.join('\n'), String(poly.store.get(key, '') || '')));
  }
  // An image the engine already keeps for the chat, as the box holds one: its copy's address, and its file name for the send.
  const keptImage = (chatId, file, name) => ({ name: name || 'image', type: '', path: '', url: poly.url(`${view.chatPath(chatId, 'images')}/${enc(file)}`), file, saved: Promise.resolve(file), savedFor: chatId });
  const keptImages = (chatId, files, names) => (Array.isArray(files) ? files : []).map((file, at) => (typeof file === 'string' && file ? keptImage(chatId, file, names?.[at]) : null)).filter(Boolean);
  // Insert text at the caret (after a space for paths/selections, or on its own line for diff comments) as an undoable
  // step (`insertText` for plain textarea, transaction for ProseMirror).
  function typeInto(start, end, text) {
    input.focus();
    input.setSelectionRange(start, end);
    if (!document.execCommand?.('insertText', false, text)) input.setRangeText(text, start, end, 'end');
  }
  function insert(text, ownLine = false) {
    if (rich) { rich.insert(text, ownLine); rich.focus(); return; }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const gap = ownLine ? (before && !before.endsWith('\n') ? '\n' : '') : (before && !/\s$/.test(before) ? ' ' : '');
    typeInto(start, end, `${gap}${text}${ownLine ? '\n' : ''}`);
    edited();
  }
  // Insert a diff line comment for the next message formatted as "path:line: comment".
  const comment = ({ path, line, text }) => insert(`${path}:${line}: ${text}`, true);
  function fill(text) {
    if (input.disabled) return;
    if (rich) { rich.setText(text, true); input.value = text; } else typeInto(0, input.value.length, text);
    edited();
    focusBox();
  }
  function focus() { if (!input.disabled) focusBox(); }

  // ---- Unified caret completion list (`@`, `/`, `$`, `#`, `!`) -------------------------------------------------------
  // State and container live here; fetching and row rendering lazy-load from `final-compose/mention.js` on first use.
  let mentionLoad = null, mentionParts = null;
  function mentionModule() {
    return (mentionLoad ||= Promise.all([import('./final-compose/mention.js'), picker.load()])
      .then(([module]) => (mentionParts = module.mentionParts({ view, textBeforeCaret, selection, poly, mention, closeMention, drawMention, missing, mentionList, make, input, enc, commandsFor, commandsKey, button, chooseMention, subagentMentions, picker, appCommands })))
      .catch(error => { mentionLoad = null; throw error; }));
  }
  function updateMention() { mentionModule().then(parts => parts.updateMention(), error => view.fail(error)); }
  function readCommands() { mentionModule().then(parts => parts.readCommands(), error => view.fail(error)); }
  function commandRows() { return mentionParts.commandRows(); }
  function skillRows() { return mentionParts.skillRows(); }
  function atRows() { return mentionParts.atRows(); }
  function referenceRows() { return mentionParts.referenceRows(); }
  const mention = { open: false, kind: null, start: -1, query: '', paths: null, folders: null, commands: null, servers: null, plugins: null, references: null, sigil: '#', note: null, reading: new Set(), items: [], active: 0, ticket: 0, read: null };
  function closeMention() {
    Object.assign(mention, { open: false, kind: null, start: -1, paths: null, folders: null, commands: null, servers: null, plugins: null, references: null, sigil: '#', note: null, reading: new Set(), items: [], active: 0, read: null });
    mention.ticket += 1;
    mentionList.hidden = true;
    input.removeAttribute('aria-activedescendant');
  }
  // Slash commands and Codex skills (`AgentCommand.skill`) for the selected agent (`GET /api/chats/:id/commands`, or
  // `/api/projects/:id/commands` for unsaved chats). The engine filters out Poly-managed commands (`/model`, `/config`,
  // `/autocompact`) and marks unavailable rows with reasons; an open list refreshes on turn start/end or agent change
  // (`commandsFor` in `update`).
  const commandsFor = () => { const chat = view.chat(); return `${selection().agent}:${chat?.status || ''}:${chat?.turn?.id || chat?.last?.turn || ''}`; };
  // Cache command/skill/alias names last returned by the agent (`final-compose/mention.js` `readCommands`) so Poly's
  // fallback `/remote-control` and `/rc` defer to any user- or CLI-defined command of the same name.
  const commandsKey = () => `${poly.state.chatId || `project:${poly.state.project?.id || ''}`}:${selection().agent}`;
  const cliOffers = name => mention.offered?.key === commandsKey() && mention.offered.names.has(name);
  // Serialize an existing interactive sub-agent as `agent://<thread>`, labeled with its canonical `subagentName` to
  // match its sidebar row and tab header.
  function subagentMentions(query) {
    if (selection().agent !== 'codex') return [];
    return (view.chat()?.background || []).filter(task => task.kind === 'agent' && task.agent === 'codex'
      && task.canMessage === true && `${subagentName(task)} ${task.id}`.toLowerCase().includes(query)).map(task => {
      const name = subagentName(task);
      const label = name.replace(/[\\\[\]]/g, character => `\\${character}`);
      return { kind: 'subagent', name, where: `Sub-agent · ${task.state}`, text: `[@${label}](agent://${enc(task.id)})` };
    });
  }
  // Built-in app slash commands listed ahead of agent commands: each executes locally via `poly.commands.run` or the
  // composer control and is never sent to the agent. Stays identifiable when unavailable. Claude Code's `/review` remains
  // its own agent command.
  function appCommands() {
    const chat = view.chat();
    const made = Boolean(poly.state.chatId && chat);
    const stuck = locked() || away();
    const list = [];
    const add = (name, description, run, disabled = false) => list.push({ name, description, hint: '', aliases: [], app: true, run, ...(disabled ? { disabled: true } : {}) });
    add('new', 'Start a blank chat in the same workspace', () => poly.commands.run('chat.new'));
    add('model', 'Choose the model for the current chat', () => picker.open(), stuck);
    add('reasoning', 'Choose the reasoning effort for the current chat', () => picker.openEffort(picker.effort.offsetParent ? picker.effort : input), stuck || !picker.effortShown());
    // Plan command when plan mode is supported (Codex, Antigravity, an ACP agent with a plan mode of its own,
    // `AgentInfo.modes.plan`) or currently active.
    const ownPlan = isGenericAcp(sel.agent) && Boolean(infoOf(sel.agent)?.modes?.plan);
    if (sel.agent === 'codex' || sel.agent === 'antigravity' || ownPlan || sel.plan) add('plan', sel.plan ? 'Turn plan mode off' : 'Turn plan mode on', () => setPlan(!sel.plan), stuck);
    const fast = picker.fastSpeed();
    const on = fast && sel.speed === fast.value;
    add('fast', on ? `Turn off ${fast.label} and return to standard speed` : fast?.detail || `Turn on ${fast?.label || 'Fast'}`, () => setSpeed(on ? null : fast.value), stuck || !fast);
    if (sel.agent === 'codex') add('review', 'Review uncommitted changes or compare against a branch', () => reviewMenu(), stuck || Boolean(currentPending()) || !reviewOffered());
    // Local `/rewind` timeline for Claude Code (headless CLI cannot render its interactive TUI).
    add('rewind', 'Rewind the code and/or conversation to before a message', () => poly.commands.run('chat.rewind'), !made || running());
    // Local `/remote-control` (`/rc`) toggle for Claude Code (`POST …/remote-control`). Only shown as a fallback when
    // the CLI's own command list does not already define a command or skill with that name, so user-defined commands are
    // never shadowed.
    if (poly.state.remoteSession?.remote !== true && (sel.agent === 'claude' || remoteActive()) && !cliOffers('remote-control')) {
      const on = remoteActive();
      list.push({ name: 'remote-control', description: on ? 'Stop using this session from other devices' : 'Use this session from your phone or a browser too',
        hint: '', aliases: cliOffers('rc') ? [] : ['rc'], app: true, run: () => setRemote(!on), ...(!made || stuck ? { disabled: true } : {}) });
    }
    add('rename', 'Rename the current chat', () => poly.commands.run('chat.rename'), !made);
    add('archive', 'Archive the current chat', () => poly.commands.run('chat.archive'), !made);
    add('pin', 'Pin or unpin the current chat', () => poly.commands.run('chat.pin'), !made);
    add('mcp', 'Show MCP server status', showServers);
    add('status', 'Show session, context and rate limits', showStatus);
    if (sel.agent === 'codex') add('init', 'Create AGENTS.md with repository instructions', async () => {
      try {
        const id = poly.state.chatId || await poly.ensureChat();
        if (!id) return;
        await saves;
        const body = await ownSelection();
        if (!body) return;
        await poly.post(view.chatPath(id, 'init-instructions'), body);
        await poly.openChat(id);
      } catch (error) { view.fail(error); }
    }, stuck || running());
    // Codex's `/memories`, its picker drawn here (`showMemories`); not while a turn runs, as Codex's screen refuses it then.
    if (poly.state.remoteSession?.remote !== true && sel.agent === 'codex') add('memories', 'Configure memory use and generation', () => showMemories(), stuck || running());
    // Offered for ACP chats too: Fork chat's dialog lets the user pick the target agent, copying history and preparing a
    // switch brief when forking across agents (`src/engine.ts` `forkChat`).
    add('fork', 'Fork this conversation', () => poly.commands.run('chat.fork'), !made || stuck);
    list.push({ name: 'compare', description: 'Compare 2–3 agents side by side', hint: '[prompt]', aliases: [], app: true, takesWords: true, disabled: !poly.state.project || away(), run: words => poly.commands.run('chat.compare', { ...compareFrom(), prompt: words }) });
    return [...list, ...frameSideCommands()];
  }
  // `/side`: offered in every chat (explaining why when unavailable via `conversation.js` `openSideChat`). With multiple
  // agents installed, opens a picker at the composer (active agent first); `/side <question>` opens and asks immediately.
  function frameSideCommands() {
    return [{ name: 'side', description: 'Start a side chat', hint: '[question]', aliases: [], app: true, disabled: false, takesWords: true, run: words => chooseSide(words) }];
  }
  // Agent list comes from `view.sideAgents`, each shown with its logo. When invoked with an inline question, sends
  // directly to the chat's own agent without a picker, restoring the text to the box if it cannot be asked yet.
  function chooseSide(question = '') {
    const asked = String(question || '').trim();
    const agents = view.sideAgents();
    const open = agent => view.openSide(agent, 'slash', asked || null);
    if (asked || agents.length < 2) {
      const opened = open(agents[0]?.id || null);
      if (opened === false && asked) fill(`/side ${asked}`);
      return opened;
    }
    poly.ui.menu(rich?.dom || input, agents.map(agent => ({ label: `Side chat with ${agent.name}`, mark: view.mark(agent.id), run: () => open(agent.id) })));
    return true;
  }
  // `/mcp`: opens the sidebar's Sources card (`lower.js`, `chat.sources`) showing live MCP server statuses from the
  // chat's process (with Reconnect for Claude Code and a link to Settings › Extensions › MCP servers). Because CLIs only
  // report MCP status from an active chat process (and ACP agents report none), shows a plain message if none have been
  // reported yet.
  function showServers() {
    if (!poly.state.chatId) { poly.settings.open('mcp'); return; }
    poly.commands.run('chat.sources');
    const chat = view.chat();
    if (!chat) return;
    const agent = sel.agent;
    if ((chat.sources?.servers || []).some(server => server.agent === agent && server.status)) return;
    const name = view.agentName(agent);
    poly.ui.toast(view.isAcp(agent) ? `${name} does not report its MCP servers.`
      : `${name} has reported no MCP servers in this chat since Poly started. It reports them when it starts here.`);
  }
  function showStatus() {
    const chat = view.chat();
    const agent = chat?.turn?.agent || sel.agent;
    const state = chat?.agents?.[agent];
    const reading = chat?.turn?.context || state?.context;
    // The Codex app's lines (`composer.statusPlain.*`): the CLI's session, which its own resume takes (Poly's chat id is
    // no use to a person), and "45% left (55K used / 258K)".
    const figures = reading && [reading.used != null && `${short(reading.used)} used`, reading.window != null && short(reading.window)].filter(Boolean).join(' / ');
    const rows = [['Session', state?.session || (chat ? 'Not reported' : 'Not started')],
      ['Context', reading ? [reading.percent != null && `${reading.percent}% ${reading.sense || ''}`.trim(), figures && `(${figures})`].filter(Boolean).join(' ') || 'Not reported' : 'Not reported']];
    const body = make('div', 'dialog-scroll');
    for (const [label, value] of rows) body.append(make('p', '', `${label}: ${value}`));
    const windows = view.windowsFor(agent, sel.model, view.connection());
    const failed = usage.unreachable(agent, view.connection());
    // An agent with no plan usage of its own: the plan it runs on, else its session's pay-as-you-go cost, as it reported
    // them (`usage.reported`). Rate limits only where there is a window, a failure or a reason to say; else no lines.
    // Claude Code or Codex on a maker's plan (`Spend.plan`): that plan, never "Pay per token".
    const onPlan = state?.spend?.plan || null;
    const told = isGenericAcp(agent) ? usage.reported(chat, agent, view.connection()) : onPlan ? { plan: onPlan } : null;
    if (told?.plan) body.append(make('p', '', `Plan: ${told.plan}`));
    if (told?.cost) body.append(make('p', '', `This session: ${told.cost}`));
    const said = windows.length || failed || onPlan ? null : usage.note(agent, view.connection());
    if (windows.length || failed || said) body.append(make('p', '', 'Rate limits'));
    if (failed) {
      const line = make('p', 'usage-error', failed.message);
      if (failed.detail) line.title = failed.detail;
      body.append(line);
      const lastAt = windows.length ? usage.checked(agent, view.connection()) : null;
      if (lastAt) body.append(make('p', '', `Last checked ${poly.ui.time(lastAt)}`));
    } else if (said) {
      body.append(make('p', '', said));
    }
    for (const window of windows) body.append(make('p', '', `${window.label || window.name || 'Limit'}: ${[usage.leftText(window), usage.resetText(window) || 'Reset not reported'].filter(Boolean).join(' · ')}`), usage.usageBar(window));
    shell.dialog({ title: 'Status', body, submit: 'Done', cancel: null });
  }
  // Codex's `/memories` (Codex 0.173, `tui/src/chatwidget.rs` `open_memories_popup`, `bottom_pane/memories_settings_view.rs`):
  // with its memories feature off, it asks first to turn it on; then its two settings, each a check box with Codex's line,
  // saved together, and Reset all memories, asked again before it goes. Each choice is made by Codex's own requests
  // (`src/engine.ts`, `setCodexMemories`), and what Codex's screen writes after it, the chat shows. `given`: another chat's,
  // a side chat's where `/memories` is typed in its box (`final-conversation/side.js`, through `poly.composer.memories`).
  async function showMemories(given = null) {
    try {
      const startKey = chatKeyOf();
      const made = given || poly.state.chatId ? null : await poly.ensureChat();
      const chatId = given || poly.state.chatId || made;
      if (!chatId) return;
      if (made && (chatKeyOf() === startKey || poly.state.chatId === made)) {
        const kept = sel;
        await Promise.resolve(poly.openChat(made)).catch(() => {});
        if (poly.state.chatId === made) { sel = kept; update(); }
      }
      const path = view.chatPath(chatId, 'memories');
      const now = await poly.get(path);
      if (!now.enabled) {
        const enable = await poly.ui.confirm({ title: 'Enable memories?', body: 'Memories are off in Codex. Turned on, they apply to new threads; this one is unchanged.', confirm: 'Enable' });
        if (enable) await poly.post(path, { action: 'enable' });
        return;
      }
      const choice = (checked, name, detail) => {
        const box = poly.ui.el('input', { type: 'checkbox', checked, 'aria-label': name });
        return { box, row: poly.ui.el('label', { class: 'pick-row' }, box,
          poly.ui.el('span', { class: 'pick-text' }, poly.ui.el('span', { class: 'pick-name' }, name), poly.ui.el('span', { class: 'pick-detail' }, detail))) };
      };
      const use = choice(now.use, 'Use memories', 'Use memories starting with the next thread');
      const generate = choice(now.generate, 'Generate memories', 'Generate memories from this thread and future threads');
      const reset = poly.ui.el('button', { type: 'button', class: 'btn' }, 'Reset all memories…');
      const answer = await shell.dialog({
        title: 'Memories', body: [use.row, generate.row], submit: 'Save', extra: reset,
        onSubmit: () => poly.post(path, { action: 'save', use: use.box.checked, generate: generate.box.checked }),
        onOpen: (_node, finish) => { reset.onclick = () => finish('reset'); },
      });
      if (answer !== 'reset') return;
      const sure = await poly.ui.confirm({ title: 'Reset all memories?', body: 'This clears local memory files and rollout summaries for the current Codex home.', confirm: 'Reset', danger: true });
      if (sure) await poly.post(path, { action: 'reset' });
    } catch (error) { view.fail(error); }
  }
  // The same local dispatch for a chosen row and a typed command, before either Send or Queue.
  // `words`: what follows the command's name, given to a command that takes it (`takesWords`: `/side <question>`).
  function runAppCommand(entry, words = '') {
    if (entry.disabled) poly.ui.toast(`/${entry.name} is not available in this chat right now.`);
    else {
      try { if ((entry.takesWords ? entry.run(words) : entry.run()) === false) poly.ui.toast(`/${entry.name} is not available in this chat right now.`); }
      catch (error) { view.fail(error); }
    }
  }
  function dispatchAppCommand(text) {
    const name = /^\/([^\s/]+)(?:\s|$)/.exec(text)?.[1]?.toLowerCase();
    const entry = name && appCommands().find(command => command.name === name || command.aliases?.includes(name));
    if (!entry) return false;
    closeMention();
    if (!entry.disabled) { input.value = ''; rich?.setText(''); edited(); }
    runAppCommand(entry, text.slice(name.length + 1).trim());
    return true;
  }
  function drawMention() {
    if (!mention.open) return;
    mentionList.replaceChildren(...(mention.kind === 'command' ? commandRows() : mention.kind === 'skill' ? skillRows() : mention.kind === 'reference' ? referenceRows() : atRows()));
    mentionList.hidden = !mentionList.childElementCount;
    if (mention.items.length) input.setAttribute('aria-activedescendant', `${mentionList.id}-${mention.active}`);
    else input.removeAttribute('aria-activedescendant');
    mentionList.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
  }
  function chooseMention(entry) {
    // The "/", "@" or "$" and what was typed after it, up to the caret, give way to the choice, the caret after it.
    const typed = (textBeforeCaret() ?? '').length - mention.start;
    // Insert as its own undoable step (native `insertText` or a ProseMirror transaction).
    const replace = text => {
      if (rich) { rich.replaceBefore(typed, text); return; }
      const caret = input.selectionStart;
      typeInto(caret - typed, caret, text);
    };
    // Keep "#12" in the text and attach the fetched issue/PR details as a removable chip.
    if (entry.kind === 'reference') {
      const key = draftKey();
      replace(`${entry.name} `);
      closeMention(); edited();
      poly.get(`/api/git/reference?${view.scope()}&kind=${enc(entry.ref)}&number=${entry.number}`).then(result => {
        // Show a plain message when the project has no GitHub or GitLab remote.
        if (result?.error === 'no-remote') throw new Error('This project has no GitHub or GitLab remote.');
        if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error(`${entry.name} returned no text.`);
        const item = { name: `${entry.name} ${result.title || ''}`.trim(), text: result.text };
        if (draftKey() === key) { attachments.push(item); saveDraft(); drawAttachments(); drawAction(); }
        else poly.store.set(`${key}:texts`, [...poly.store.get(`${key}:texts`, []), item]);
      }).catch(error => view.fail(error));
      focusBox();
      return;
    }
    // App commands restore the text before "/" and execute immediately; model mentions restore before "@" and switch models.
    if (entry.app || entry.kind === 'model') {
      replace('');
      closeMention();
      edited();
      if (entry.app) runAppCommand(appCommands().find(command => command.name === entry.name) || { ...entry, disabled: true }); else entry.choose();
      return;
    }
    // Insert a file or folder using the CLI's mention syntax: `@path` in Claude, plain/quoted path elsewhere.
    const text = mention.kind === 'command' ? `/${entry.name}`
      : mention.kind === 'at' && (!entry.kind || entry.kind === 'folder') ? mentionOf(entry.text)
      : entry.kind === 'chat' ? quotePathForPrompt(entry.text)
      : entry.text;
    replace(`${text} `);
    closeMention();
    edited();
    focusBox();
  }
  function mentionKey(event) {
    const count = mention.items.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (count) { mention.active = (mention.active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count; drawMention(); }
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && count) {
      event.preventDefault();
      const entry = mention.items[mention.active];
      // When Enter is configured to send, pressing Enter on an agent slash command sends it immediately (while Tab only
      // completes it). Skills and commands with required argument hints (e.g. `/add-dir <path>`) complete with a trailing
      // space instead of sending; commands whose arguments are all optional (e.g. `[name]` or `/compact`) send right away.
      const needsArgument = Boolean(entry.hint) && !/^\s*\[|\boptional\b/i.test(entry.hint);
      const runs = event.key === 'Enter' && mention.kind === 'command' && !entry.app && !entry.skill && !needsArgument && !event.shiftKey && !event.altKey && !event.ctrlKey && sends(event.metaKey);
      chooseMention(entry);
      if (runs) enterSend();
      return true;
    }
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); closeMention(); return true; }
    return false;
  }

  // ---- Images and files (`createIntake`, above, wired to this composer) ----------------------------------------------
  const { addImages, addImage, drawAttachments, keep, takePaths, takeFiles, pickFiles, boxPaste, mentionOf, dragOver, dragEnd, drop, upload } = createIntake(view, {
    items: () => attachments, setItems: list => { attachments = list; }, strip, form, dropHint,
    insert: (...args) => insert(...args), saveDraft: () => saveDraft(), drawAction: () => drawAction(),
    chatOf: () => poly.state.chatId, remoteOf: () => poly.state.project?.connection || null, agent: () => selection().agent,
    off: () => off(), blocked: () => !poly.state.project || away(),
  });
  files.addEventListener('change', () => { takeFiles([...files.files]); files.value = ''; });
  input.addEventListener('paste', boxPaste);
  form.addEventListener('drop', event => { event.stopPropagation(); drop(event); });
  // ---- Keyboard shortcuts and send/queue dispatch --------------------------------------------------------------------
  const sendKey = () => poly.store.get('send-shortcut', 'enter');
  const multiline = () => input.value.includes('\n');
  // Whether ⏎ (with ⌘ or not) sends under the send key in force; else it makes a new line, as the box does by itself.
  function sends(command) { return sendsBy(poly.store, input.value, command); }
  // While a turn is running and the box holds text, Return performs the configured "Follow-up behavior" (steer or queue)
  // and Tab performs the opposite once. If the active turn cannot accept steering (e.g. an ACP agent or a non-steerable
  // phase), Return falls back to queuing instead of refusing. In Codex and Claude chats, a leading "!" starts a shell
  // command (unless "!" + digits is a GitLab MR mention, matching `src/engine.ts` `shellOf`): Codex's at once, Claude's
  // queued for its running turn's end, never given to that turn as words; normal messages wait while only a user shell
  // command is running.
  const opensCommand = () => { const text = composedText().trim(); return text.startsWith('!') && !/^!\d+(?:\s|$)/.test(text); };
  const runsNow = () => { const chat = view.chat(); return chat?.status === 'running' && chat.turn?.agent === 'codex' && Boolean(chat.turn.steerable) && opensCommand(); };
  const commandWaits = () => { const chat = view.chat(); return chat?.status === 'running' && chat.turn?.agent === 'claude' && opensCommand(); };
  const commandTurn = () => { const turn = view.chat()?.turn?.id; return Boolean(turn) && (poly.state.records || []).some(record => record.type === 'message' && record.turn === turn && record.shell && !record.steer); };
  const returnQueues = () => { const chat = view.chat(); return chat?.status === 'running' && !runsNow() && (followUpMode(poly.store) === 'queue' || !chat.turn?.steerable || commandTurn() || commandWaits()); };
  const shellMode = () => {
    const agent = unsettled() ? shell.chatSummary(poly.state.chatId)?.agent : sel?.agent;
    return opensCommand() && (runsNow() || ((agent === 'codex' || agent === 'claude') && (view.chat()?.status !== 'running' || returnQueues())));
  };
  function canTab() {
    const chat = view.chat();
    if (chat?.status !== 'running' || off() || missing() || !(input.value.trim() || attachments.length) || runsNow() || commandTurn() || commandWaits() || comparing()) return false;
    return Boolean(chat.turn?.steerable);
  }
  // The words Tab's choice is named by, in the round button's tooltip and the box's hint for a screen reader.
  const tabWords = () => (canTab() ? (returnQueues() ? 'Steer' : 'Queue') : '');
  function drawHint() {
    const other = tabWords();
    const words = `${SEND_HINT[sendKey()] || SEND_HINT.enter}${other ? ` Tab to ${other.toLowerCase()} message.` : ''}`;
    if (hint.textContent !== words) hint.textContent = words;
  }
  // Compare broadcast helpers: slash commands, `!` shell prefixes, and edit-last-message mode always stay local to this pane.
  function broadcastLocalReason() {
    if (editing !== null) return 'Editing targets this pane only';
    const trimmed = composedText().trim();
    if (trimmed.startsWith('/')) return 'Slash commands run in this pane only';
    if (opensCommand()) return 'Shell commands run in this pane only';
    return null;
  }
  function shouldBroadcast(override = null) {
    if (override === false) return false;
    if (broadcastLocalReason()) return false;
    if (override === true) return Boolean(broadcast?.canBroadcast?.());
    return Boolean(broadcast?.isActive?.());
  }
  function blockedBroadcastImages() {
    if (unsettled() || !attachments.some(item => typeof item.text !== 'string')) return [];
    const names = new Set(broadcast?.imagelessPeers?.() || []);
    const own = imagelessName(sel.agent);
    if (own) names.add(own);
    return [...names];
  }
  const listNames = names => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
  async function sendBroadcast() {
    if (held() && !(await selectionReady())) return;
    const startKey = chatKeyOf();
    if (!startKey || pendingByChat.has(startKey) || off() || noAgent() || missing()) return;
    const text = composedText().trim();
    if (!text && !attachments.length) return;
    const blocked = blockedBroadcastImages();
    if (blocked.length) {
      const count = broadcast?.peerCount?.() || '';
      poly.ui.toast(`${listNames(blocked)} ${blocked.length === 1 ? 'doesn’t' : 'don’t'} accept images — remove the image or turn off All ${count}`.trim(), { error: true });
      return;
    }
    const sending = attachments.slice();
    const entry = { kind: 'send' };
    pendingByChat.set(startKey, entry);
    const flightEntry = takeOff(draftKey());
    update();
    try {
      await broadcast.onSubmit({ text, attachments: sending, sourceChatId: poly.state.chatId });
      landed(flightEntry);
    } catch (error) {
      giveBack(flightEntry, null, sending.filter(item => !item.refused));
      poly.ui.toast(error?.message || 'Could not send to compare panes.', { error: true });
    } finally {
      if (pendingByChat.get(startKey) === entry) pendingByChat.delete(startKey);
      update();
      if (chatKeyOf() === startKey) focus();
    }
  }
  // Send while this box's model menu compares (`picker.comparePicks`): the comparison the Compare dialog starts with these
  // agents and its defaults (`compare.js` `startCompare`, through the dialog's own send); the draft goes and the ticks end
  // once it has started; a refusal leaves both, said in a notice.
  async function sendCompare() {
    if (held() && !(await selectionReady())) return;
    const currentPicks = comparing();
    if (!currentPicks) return;
    const startKey = chatKeyOf();
    if (!startKey || pendingByChat.has(startKey) || off() || noAgent() || missing()) return;
    if (!composedText().trim() && !attachments.length) return;
    const from = compareFrom();
    const entry = { kind: 'send' };
    pendingByChat.set(startKey, entry);
    update();
    try {
      const { startCompare } = await import('./final-conversation/compare.js');
      await startCompare({ ...from, picks: currentPicks });
    } catch (error) {
      poly.ui.toast(error?.message || 'Could not start the comparison.', { error: true });
    } finally {
      if (pendingByChat.get(startKey) === entry) pendingByChat.delete(startKey);
      update();
    }
  }
  // The menu's ticks Send compares, where it would send this box's words (not a slash or shell command, nor an edit).
  function comparing() { return broadcastLocalReason() ? null : picker.comparePicks(); }
  // Return, the round button and Tab: a comparison while the model menu compares; broadcast when Compare broadcast
  // applies; else to the queue or `send`. `queueing` decides as the message goes: a chat drawn from what was kept of it
  // goes once read (`held`), queued only where it still runs then.
  const submit = (queueing = returnQueues, { broadcastOverride = null } = {}) => {
    if (view.unconfirmed?.()) return selectionReady().then(ready => (ready ? submit(queueing, { broadcastOverride }) : undefined));
    const picks = comparing();
    if (picks) return sendCompare();
    if (shouldBroadcast(broadcastOverride)) return sendBroadcast();
    return queueing() ? queue() : send();
  };
  input.addEventListener('input', () => { edited(); updateMention(); });
  input.addEventListener('blur', boxBlur);
  function boxBlur() { setTimeout(() => { if (document.activeElement !== input && !rich?.dom.contains(document.activeElement)) closeMention(); }, 150); }
  // The caret is on the box's first line.
  const firstLine = () => (rich ? rich.firstLine() : !input.value.slice(0, input.selectionStart).includes('\n'));
  const lastLine = () => (rich ? rich.lastLine() : !input.value.slice(input.selectionEnd).includes('\n'));
  input.addEventListener('keydown', boxKey);
  // Handle Return from the composer (including inside rich-editor code blocks and lists). While the missing-folder
  // restore bar is shown, toast why nothing was sent and keep the draft intact.
  function enterSend() {
    const gone = missing();
    if (gone && (input.value.trim() || attachments.length)) { poly.ui.toast(gone.words); return; }
    if ((input.value.trim() || attachments.length) && !action.disabled) submit();
  }
  // Prompt history recall with ↑ and ↓: ↑ in an empty box (or on the first line of a recalled prompt) steps backward
  // through prior messages in this chat; ↓ on the last line steps forward until empty. Editing a recalled prompt turns it
  // into a normal draft, and each step is undoable.
  let recall = null;
  let recalling = null;
  const sentPrompt = row => row.type === 'message' && row.role === 'user' && !row.steer && !row.from && typeof row.text === 'string' && row.text.trim();
  // A seq cursor survives tail eviction. The engine selects just the person's own prompts.
  // Filter again for an older remote engine which answers unfiltered pages.
  async function* promptHistory(chat, before, seq, stale, limit = 200) {
    while (chat && !stale()) {
      const boundary = seq == null ? '' : `&${before ? 'before' : 'after'}=${seq}`;
      const page = await poly.get(`${view.chatPath(chat)}?window=1&history=1${boundary}&limit=${limit}`);
      if (stale()) return;
      const rows = before ? page.records.reverse() : page.records;
      for (const row of rows) if (sentPrompt(row)) yield row;
      if (!page.more) return;
      const next = rows.at(-1)?.seq;
      if (!next || (seq != null && (before ? next >= seq : next <= seq))) throw new Error('Could not read the earlier prompts.');
      seq = next;
      limit = 200;
    }
  }
  function recallTo(row) {
    const text = row?.text || '';
    recall = row ? { chat: poly.state.chatId, seq: row.seq, text } : null;
    if (rich) { rich.setText(text, true); input.value = text; } else typeInto(0, input.value.length, text);
    edited();
    if (!rich) input.setSelectionRange(input.value.length, input.value.length);
  }
  function stepRecall(direction) {
    const chat = view.chat()?.id;
    if (!chat) return false;
    if (recalling && !recalling.stale()) { recalling.steps.push(direction); return true; }
    const active = recall && recall.chat === chat && recall.text === input.value;
    const before = direction < 0;
    if (before ? (active ? !firstLine() : input.value || attachments.length) : !active || !lastLine()) return false;
    const seq = active ? recall.seq : null;
    const rows = poly.state.records;
    const adjacent = before ? rows.findLast(row => (seq === null || row.seq < seq) && sentPrompt(row))
      : rows.find(row => row.seq > seq && sentPrompt(row));
    if (!poly.state.more || (before ? adjacent : rows[0]?.seq <= seq + 1)) {
      if (!active && !adjacent) return false;
      if (adjacent || !before) recallTo(adjacent);
      return true;
    }
    const text = input.value;
    const request = { steps: [], stale: () => recalling !== request || poly.state.chatId !== chat || input.value !== text || input.disabled || prompts.open };
    recalling = request;
    promptHistory(chat, before, seq, request.stale, 1).next().then(({ value }) => {
      if (request.stale()) return;
      recalling = null;
      if (value || !before) recallTo(value);
      for (const step of request.steps) stepRecall(step);
    }, error => { if (!request.stale()) view.fail(error); }).finally(() => { if (recalling === request) recalling = null; });
    return true;
  }
  // ---- Reverse prompt search (⌃R) ------------------------------------------------------------------------------------
  // Type to filter previous prompts, ↑/↓ or ⌃R to cycle matches, Return/Tab to insert as an undoable step (`fill`), Esc
  // to cancel, and ⌃S to cycle scope across this chat, this project, and all projects. Prompts in the active chat come
  // from prompt-only pages. Like cross-chat search, retain previews and fetch full text on selection.
  const SCOPES = { chat: 'This chat', project: 'This project', all: 'All projects' };
  const prompts = { open: false, scope: 'project', items: [], active: 0, ticket: 0, timer: 0 };
  const promptField = make('input', 'prompt-search-field');
  promptField.type = 'text';
  promptField.placeholder = 'Search earlier prompts';
  promptField.setAttribute('aria-label', 'Search earlier prompts');
  promptField.setAttribute('autocomplete', 'off');
  promptField.spellcheck = false;
  promptField.title = '⌃R older match · ⌃S scope · Return to use';
  const promptScope = button('prompt-search-scope', '', () => { cycleScope(); promptField.focus(); });
  const promptRows = make('div', 'prompt-search-rows');
  promptRows.setAttribute('role', 'listbox');
  promptRows.id = `${hintId}-prompts`;
  promptField.setAttribute('aria-controls', promptRows.id);
  const promptHead = make('div', 'prompt-search-head');
  promptHead.append(promptField, promptScope);
  const promptPop = make('div', 'mention-list prompt-search');
  promptPop.append(promptHead, promptRows);
  promptPop.hidden = true;
  mentionList.after(promptPop);
  const sameText = (a, b) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
  async function chatPrompts(query, ticket) {
    const chat = poly.state.chatId;
    const stale = () => ticket !== prompts.ticket || !prompts.open || poly.state.chatId !== chat;
    const needle = query.toLowerCase();
    const items = [];
    const seen = new Set();
    for await (const row of promptHistory(chat, true, null, stale)) {
      if (stale()) break;
      const at = needle ? row.text.toLowerCase().indexOf(needle) : 0;
      if (at < 0) continue;
      const text = row.text;
      const normalized = text.replace(/\s+/g, ' ').trim();
      // Keep only the result list and short deduplication keys while scanning large pastes.
      const key = normalized.length <= 1024 ? normalized : globalThis.crypto?.subtle
        ? new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))).join(',') : row.seq;
      if (seen.has(key)) continue;
      seen.add(key);
      const start = Math.max(0, at - 100);
      const excerpt = Array.from(text.slice(start, start + 400)).join('');
      const preview = (start ? '…' : '') + excerpt + (text.length > start + 400 ? '…' : '');
      items.push({ text: preview, whole: null, chat, seq: row.seq, title: '' });
      if (items.length === 200) break;
    }
    return items;
  }
  async function searchPrompts() {
    const ticket = ++prompts.ticket;
    const query = promptField.value.trim();
    promptScope.textContent = SCOPES[prompts.scope];
    promptScope.title = `Searching ${SCOPES[prompts.scope].toLowerCase()} · ⌃S to change`;
    prompts.items = [];
    promptRows.replaceChildren();
    if (prompts.scope === 'chat' || !query) {
      try {
        const items = await chatPrompts(query, ticket);
        if (ticket === prompts.ticket && prompts.open) drawPrompts(items, query);
      } catch (error) { if (ticket === prompts.ticket) drawPrompts([], query, error.message); }
      return;
    }
    const projectId = prompts.scope === 'project' ? poly.state.project?.id : null;
    let hits = [];
    try {
      hits = await poly.get(`/api/search?q=${enc(query)}&limit=200${projectId ? `&projectId=${enc(projectId)}` : ''}`);
    } catch (error) {
      if (ticket === prompts.ticket) drawPrompts([], query, error.message);
      return;
    }
    if (ticket !== prompts.ticket || !prompts.open) return;
    const items = [];
    for (const hit of (Array.isArray(hits) ? hits : []).filter(hit => hit.role === 'user')) {
      const text = String(hit.snippet || '');
      if (items.some(item => sameText(item.text, text))) continue;
      items.push({ text, whole: null, chat: hit.chat, seq: hit.seq, title: hit.chat === poly.state.chatId ? '' : hit.title || '' });
    }
    drawPrompts(items, query);
  }
  function drawPrompts(items, query, failed = null) {
    prompts.items = items;
    prompts.active = Math.min(prompts.active, Math.max(0, items.length - 1));
    const rows = items.map((item, index) => {
      const row = button(`mention-row prompt-search-row${index === prompts.active ? ' active' : ''}`, '', () => usePrompt(index));
      row.id = `${promptRows.id}-${index}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === prompts.active));
      row.title = item.text;
      row.append(make('span', 'prompt-search-text', item.text.replace(/\s+/g, ' ').trim()));
      if (item.title) row.append(make('span', 'mention-description prompt-search-chat', item.title));
      row.addEventListener('pointerdown', event => event.preventDefault());
      return row;
    });
    const empty = failed || (query ? 'No earlier prompt matches' : 'No earlier prompts in this chat');
    promptRows.replaceChildren(...(rows.length ? rows : [make('p', 'mention-note', empty)]));
    if (rows.length) promptField.setAttribute('aria-activedescendant', rows[prompts.active].id); else promptField.removeAttribute('aria-activedescendant');
    rows[prompts.active]?.scrollIntoView({ block: 'nearest' });
  }
  function openPrompts() {
    if (input.disabled) return false;
    closeMention();
    if (!prompts.open) { prompts.open = true; prompts.active = 0; promptField.value = ''; }
    else { stepPrompt(1); return true; }
    promptPop.hidden = false;
    promptField.focus();
    searchPrompts();
    return true;
  }
  function closePrompts(focusTheBox = true) {
    if (!prompts.open) return;
    prompts.open = false;
    prompts.ticket += 1;
    clearTimeout(prompts.timer);
    promptPop.hidden = true;
    prompts.items = [];
    promptRows.replaceChildren();
    if (focusTheBox) focusBox();
  }
  function stepPrompt(delta) {
    if (!prompts.items.length) return;
    prompts.active = Math.max(0, Math.min(prompts.items.length - 1, prompts.active + delta));
    drawPrompts(prompts.items, promptField.value.trim());
  }
  function cycleScope() {
    const order = Object.keys(SCOPES);
    prompts.scope = order[(order.indexOf(prompts.scope) + 1) % order.length];
    prompts.active = 0;
    searchPrompts();
  }
  async function usePrompt(index = prompts.active) {
    const item = prompts.items[index];
    if (!item) return;
    const ticket = prompts.ticket;
    let text = item.whole;
    if (text === null) {
      try {
        const answer = await poly.get(`/api/chats/${enc(item.chat)}?after=${Math.max(0, item.seq - 1)}&limit=1`);
        if (ticket !== prompts.ticket || !prompts.open) return;
        const record = (answer?.records || []).find(each => each.seq === item.seq);
        text = typeof record?.text === 'string' ? record.text : null;
      } catch (error) { view.fail(error); return; }
      if (text === null) { view.fail('That prompt could not be read from its chat.'); return; }
    }
    closePrompts(false);
    fill(text);
  }
  promptField.addEventListener('input', () => {
    prompts.ticket += 1;
    prompts.items = [];
    prompts.active = 0;
    clearTimeout(prompts.timer);
    prompts.timer = setTimeout(searchPrompts, prompts.scope === 'chat' ? 0 : 150);
  });
  promptField.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePrompts(); }
    else if (event.key === 'ArrowDown' || (ctrl && event.key.toLowerCase() === 'r')) { event.preventDefault(); stepPrompt(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); stepPrompt(-1); }
    else if (ctrl && event.key.toLowerCase() === 's') { event.preventDefault(); cycleScope(); }
    else if ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Tab' && !event.shiftKey)) { event.preventDefault(); usePrompt(); }
  });
  promptField.addEventListener('blur', () => {
    setTimeout(() => { if (prompts.open && !promptPop.contains(document.activeElement)) closePrompts(false); }, 0);
  });
  poly.commands.register('composer.searchPrompts', { title: 'Search Earlier Prompts', run: () => openPrompts() });

  function boxKey(event) {
    // Leave IME composition untouched (Safari sends confirming Enter as keyCode 229).
    if (event.isComposing || event.keyCode === 229) return;
    // ⌃R: the prompts sent before, searched, as in Claude Code (`openPrompts`).
    if (event.key.toLowerCase() === 'r' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) { event.preventDefault(); openPrompts(); return; }
    if (mention.open && mentionKey(event)) return;
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    if (event.key === 'Escape' && plain && canCancelSend()) { event.preventDefault(); stop(); return; }
    // ⇧⌘⏎ (or ⇧⌃⏎): invert Compare broadcast target for one send (this pane only while broadcast is ON;
    // one-shot broadcast while broadcast is OFF). Must preventDefault() here so ProseMirror (`rich.js`) doesn't swallow it.
    if (event.key === 'Enter' && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.altKey && broadcast?.canBroadcast?.()) {
      event.preventDefault();
      const gone = missing();
      if (gone && (input.value.trim() || attachments.length)) { poly.ui.toast(gone.words); return; }
      if (!(input.value.trim() || attachments.length)) return;
      // While Compare multi-pick ticks are active, start that comparison from this chat (never broadcast, never
      // bypassing `action.disabled` or imageless-pick checks).
      if (comparing()) {
        if (!currentPending() && !action.disabled) submit(returnQueues, { broadcastOverride: false });
        return;
      }
      const localReason = broadcastLocalReason();
      if (broadcast.isActive?.()) {
        if (!off() && !currentPending() && !noAgent()) {
          const imageless = !unsettled() && attachments.some(item => typeof item.text !== 'string') ? imagelessName(sel.agent) : null;
          if (imageless) { poly.ui.toast(`${imageless} doesn’t take images`, { error: true }); return; }
          submit(returnQueues, { broadcastOverride: false });
        }
      } else if (!localReason) {
        if (!off() && !currentPending() && !noAgent()) submit(returnQueues, { broadcastOverride: true });
      } else if (!action.disabled) {
        submit(returnQueues, { broadcastOverride: false });
      }
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && sends(event.metaKey)) {
      event.preventDefault();
      enterSend();
      return;
    }
    // Tab, with no @ or / list open; ⇧← in an empty box takes the last queued follow-up back into it, as Codex's own
    // screen does (`pending_input_preview.rs:46`, `chatwidget/input_restore.rs:300`).
    if (event.key === 'Tab' && plain && !mention.open && canTab()) { event.preventDefault(); submit(() => canTab() && !returnQueues(), { broadcastOverride: false }); return; }
    if (event.key === 'Tab' && event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !mention.open && cycleMode()) { event.preventDefault(); return; }
    if (event.key === 'ArrowLeft' && event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !input.value && followUps().some(item => !item.from)) {
      event.preventDefault();
      editFollowUp(followUps().filter(item => !item.from).at(-1));
      return;
    }
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || !plain) return;
    // In a Claude chat, ↑ on the first line while follow-ups are waiting recalls them into the composer.
    if (event.key === 'ArrowUp' && waitingHere() && firstLine()) { event.preventDefault(); takeBack(); return; }
    if (stepRecall(event.key === 'ArrowUp' ? -1 : 1)) event.preventDefault();
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (action.disabled) return;
    if (action.dataset.mode === 'stop') stop(); else submit();
  });
  poly.on('prefs', change => {
    if (change?.key === 'send-shortcut') { drawHint(); drawAction(); }
    if (change?.key === 'follow-up') update();
    // Settings' "Allow choosing Full access".
    if (['full-access-confirmed', 'hidden-efforts'].includes(change?.key)) update();
    if (change?.key === 'plain-text-composer') richMode();
  });
  // Settings › General's "Plain text composer" (off by default): when off, lazy-load ProseMirror over the textarea;
  // when on (or before loading finishes / if loading fails), use the plain textarea directly.
  const plainText = () => poly.store.get('plain-text-composer', false) === true;
  let richLoading = null;
  function richMode() {
    if (plainText()) {
      if (!rich) return;
      const focused = rich.dom.contains(document.activeElement);
      rich.destroy();
      rich = null;
      input.hidden = false;
      resize();
      if (focused) input.focus();
      return;
    }
    if (rich || richLoading) return;
    richLoading = import('./final-compose/rich.js').then(({ mountRich }) => {
      richLoading = null;
      if (plainText() || rich) return;
      const focused = document.activeElement === input;
      rich = mountRich(input, {
        keydown: boxKey, paste: boxPaste, blur: boxBlur, menuOpen: () => mention.open,
        // Whether a page command holds this chord (`rich.js` gives the page the ones the box has no use for).
        appKey: event => poly.commands.list().some(command => shell.parseKey(command.key).some(key => shell.matchesKey(key, event))),
        placeholder: () => input.placeholder, editable: () => !input.disabled,
        attributes: () => Object.fromEntries(['aria-label', 'aria-describedby', 'aria-controls', 'aria-activedescendant'].map(name => [name, input.getAttribute(name)]).filter(([, value]) => value !== null)),
      });
      input.hidden = true;
      if (focused) rich.focus();
    }, error => { richLoading = null; view.fail(`The message box's formatting could not load. ${error.message}`); });
  }
  richMode();

  // ---- Sending ------------------------------------------------------------------------------------------------------
  // Sends text from the box or a card (`continuing` for Continue, `offer` for a limit-takeover agent). Mid-turn sends
  // steer the active turn without sending a selection; a new chat is created on its first send. Immediately clears the
  // box and shows "Sending…" while preserving the draft until the engine responds (`takeOff`), restoring ahead of new
  // typing on refusal (`giveBack`). Preserves original image filenames. When editing the last message, submits via
  // `POST …/edit` (`EditInput`); retries (`conversation.js` `retry`) reuse engine-saved `images` and `imageNames`.
  async function send({ continuing = false, offer = null, text: given = null, images: again = null, imageNames: againNames = null, selection: chosen = null, background = false, plan = undefined, clearContext = false } = {}) {
    // A message right after another chat comes on screen goes once that chat's own agent, model, effort and permissions
    // are read, never with the new chat's defaults the box held meanwhile; one typed, once a chat drawn from what was kept
    // of it is read (`held`).
    const waiting = given === null && !continuing ? held : unsettled;
    if (waiting() && !(await selectionReady(waiting))) return;
    const project = poly.state.project;
    const startChatId = poly.state.chatId;
    const startKey = chatKeyOf(startChatId, project?.id);
    const startDraftKey = draftKey();
    const chat = view.chat();
    const busyTurn = chat?.status === 'running';
    const text = continuing ? '' : String(given ?? composedText()).trim();
    // Block all send paths when no agent CLI is installed (`noAgent`) without creating a chat or clearing the draft.
    if (!startKey || pendingByChat.has(startKey) || off() || noAgent()) return;
    const fromBox = given === null && !continuing;
    if (fromBox && dispatchAppCommand(text)) return;
    if (fromBox && !busyTurn && missingDefault()) {
      view.fail(`${view.agentName(sel.agent)} isn’t installed on this machine. Choose an installed agent or set it up in Settings.`);
      picker.open();
      return;
    }
    // Allow image-only messages with no text.
    const resent = !fromBox && !continuing && !busyTurn && Array.isArray(again) && again.length ? again : null;
    if (continuing ? busyTurn : !text && !(fromBox && attachments.length) && !resent) return;
    if (busyTurn && !chat.turn?.steerable) { view.fail(`${view.agentName(chat.turn?.agent)} cannot take a message right now.`); return; }
    const edits = fromBox && !busyTurn && editing?.chat === startChatId ? editing.turn : null;
    let body;
    if (offer) body = { continue: true, agent: offer };
    else if (busyTurn) body = text ? { text } : {};
    else body = { ...(chosen || selectionBody()), ...(continuing ? { continue: true } : text ? { text } : {}), ...(edits ? { turn: edits } : {}), ...(plan !== undefined ? { plan } : {}), ...(clearContext ? { clearContext: true } : {}) };
    if (resent && !offer) Object.assign(body, { images: resent, imageNames: resent.map((file, at) => (typeof againNames?.[at] === 'string' ? againNames[at] : file)) });
    if (continuing && !offer && body.agent && body.agent === (chat?.last?.agent || chat?.turn?.agent)) {
      const prompt = poly.prompts?.get?.('continue');
      const theirs = prompt && prompt.edited && !(prompt.on && !view.isAcp(body.agent));
      const words = theirs ? poly.prompts.message('continue', body.agent, '') : '';
      if (typeof words === 'string' && words.trim()) body.text = words;
    }
    const sending = fromBox ? attachments.slice() : [];
    const fingerprintBody = { ...body };
    const fingerprint = JSON.stringify([project.id, startChatId, fingerprintBody, sending.map(item => item.text ?? item.path ?? item.url)]);
    const requestId = retry?.key === fingerprint ? retry.id : randomId();
    retry = { key: fingerprint, id: requestId };
    const name = view.agentName(offer || (busyTurn ? chat.turn.agent : body.agent));
    const after = poly.state.records?.at(-1)?.seq ?? 0;

    // Track in-flight sends per chat (`pendingByChat`, `view.setSending`) so sending in one chat never locks others.
    // Cancel works through the engine (`POST …/stop` with the request id, `cancelSend`): aborts before dispatch, stops
    // and withdraws a newly started turn, or withdraws an untaken Claude steer; if already delivered, toasts why it stayed.
    // No client timeout is enforced so slow switch briefs or remote sends stay cancellable rather than aborting early.
    let settled = false;
    let made = null;
    let posted = null;
    let withdraw = null;
    let activeKey = startKey;
    const WITHDRAWN = Symbol('withdrawn');
    const flightEntry = fromBox ? takeOff(startDraftKey) : null;
    const sendingEntry = text ? { text, after, chat: startChatId || null, taken: false, cancel: null, cancelling: false } : null;
    const pendingEntry = { kind: continuing ? 'continue' : 'send', cancel: null, cancelling: false };
    const clearPending = () => {
      if (pendingByChat.get(startKey) === pendingEntry) pendingByChat.delete(startKey);
      if (activeKey !== startKey && pendingByChat.get(activeKey) === pendingEntry) pendingByChat.delete(activeKey);
    };
    // The send ended without reaching the agent: its text goes back in the box, and if a new chat was already created
    // and remains on screen it is opened cleanly so `state.chat` is loaded for subsequent sends.
    const dropped = async () => {
      if (settled) return;
      settled = true;
      pendingEntry.cancel = null;
      clearPending();
      if (sendingEntry) {
        view.deleteSending(startKey, sendingEntry);
        if (made) view.deleteSending(made, sendingEntry);
      }
      if (edits && editing?.turn === edits) editing = null;
      retry = null;
      view.announce('Cancelled.');
      if (made && (chatKeyOf() === startKey || poly.state.chatId === made)) {
        const kept = sel;
        await Promise.resolve(poly.openChat(made)).catch(() => {});
        if (poly.state.chatId === made) sel = kept;
      }
      if (flightEntry) giveBack(flightEntry, made, sending.filter(item => !item.refused));
      view.render();
      if (chatKeyOf() === startKey || (made && poly.state.chatId === made)) focus();
    };
    const cancelling = on => {
      pendingEntry.cancelling = on;
      if (sendingEntry) sendingEntry.cancelling = on;
      view.render();
      drawAction();
    };
    const cancelSend = async () => {
      if (settled || pendingEntry.cancelling) return;
      if (!posted) { await dropped(); return; }
      cancelling(true);
      let outcome;
      try {
        ({ outcome } = await poly.post(view.chatPath(posted, 'stop'), { requestId }));
      } catch (error) {
        cancelling(false);
        view.fail(`Couldn't cancel. ${error.message}`);
        return;
      }
      if (outcome === 'withdrawn') { withdraw?.(); await dropped(); return; }
      cancelling(false);
      // Said where a person sees it, as the app's other short notices are (a toast, `role="status"`, so read out too):
      // Cancel came too late, and why nothing was taken back.
      poly.ui.toast(outcome === 'given' ? `Already given to ${name}, whose turn goes on.` : `Already sent. ${name} has finished.`);
    };
    pendingEntry.cancel = cancelSend;
    if (sendingEntry) sendingEntry.cancel = cancelSend;
    pendingByChat.set(activeKey, pendingEntry);
    if (sendingEntry) view.setSending(activeKey, sendingEntry);
    view.render();
    try {
      await saves.catch(() => {});
      if (settled) return;
      let chatId = startChatId;
      if (!chatId) {
        chatId = made = await poly.ensureChat();
        if (settled) {
          // Cancelled while `ensureChat` was in flight: open the created chat if the screen moved onto it, carrying
          // back the restored draft and selection so the chat is never left unread for the next send.
          if (made && (chatKeyOf() === startKey || poly.state.chatId === made)) {
            const keptSel = sel;
            const keptText = input.value;
            const keptItems = attachments.slice();
            if (keptText || keptItems.length) {
              poly.store.set(startDraftKey, '');
              poly.store.set(`${startDraftKey}:texts`, []);
              poly.store.set(`${startDraftKey}:images`, undefined);
            }
            await Promise.resolve(poly.openChat(made)).catch(() => {});
            if (poly.state.chatId === made) {
              sel = keptSel;
              if (keptText || keptItems.length) putBack(keptText ? [keptText] : [], keptItems);
              view.render();
              focus();
            }
          }
          return;
        }
        if (!chatId) throw new Error('This chat could not be made.');
        if (selOf === 'new' && poly.state.chatId === made) selOf = made;
        // Re-key pending/sending tracking immediately from `new:<project>` to the created chat ID so Esc, Stop, and
        // inline Cancel keep finding this in-flight send during upload and `POST /send`.
        if (activeKey !== made) {
          if (pendingByChat.get(activeKey) === pendingEntry) {
            pendingByChat.delete(activeKey);
            pendingByChat.set(made, pendingEntry);
          }
          if (sendingEntry) {
            sendingEntry.chat = made;
            view.rekeySending(activeKey, made);
          }
          activeKey = made;
          view.render();
        }
      }
      const images = sending.filter(item => typeof item.text !== 'string');
      if (images.length) {
        body.images = await upload(chatId, images);
        if (settled) return;
        body.imageNames = images.map(item => item.name);
      }
      posted = chatId;
      // A send the engine has withdrawn is no longer waited for: its answer, the refusal `cancelled`, may come much later.
      const result = await Promise.race([
        poly.post(view.chatPath(chatId, edits ? 'edit' : 'send'), { ...body, requestId }),
        new Promise(resolve => { withdraw = () => resolve(WITHDRAWN); }),
      ]);
      if (result === WITHDRAWN || settled) return;
      settled = true;
      pendingEntry.cancel = null;
      if (sendingEntry) {
        sendingEntry.taken = true;
        sendingEntry.turn = result?.turn;
        sendingEntry.chat = chatId;
        sendingEntry.cancel = null;
        // Codex `/goal` replies immediately without starting a turn or recording a user message (`conversation.js` clears
        // the pending indicator).
        sendingEntry.turnless = !result?.steered && (!result?.turn || busyTurn);
        if (result?.message) sendingEntry.id = result.message;
        if (activeKey !== chatId) view.rekeySending(activeKey, chatId);
      }
      if (result?.steered && result.message && text) setKept(chatId, [...keptOf(chatId), { id: result.message, text, turn: result.turn, after }]);
      if (flightEntry) landed(flightEntry);
      if (edits && editing?.turn === edits) editing = null;
      refusal?.();
      refusal = null;
      retry = null;
      // Where Cancel came meanwhile, its own answer says what happened.
      if (!pendingEntry.cancelling) view.announce(result.steered ? `Sent to ${name}.` : `${name} is working.`);
      if (made) {
        if (background) await finishBackgroundSend(project.id, made);
        // The screen is still on this send's chat: the new chat it began from, or the chat `ensureChat` moved it to
        // (which nothing has read yet, so nothing of it is drawn until it is opened).
        else if (chatKeyOf() === startKey || poly.state.chatId === made) await poly.openChat(made);
      }
    } catch (error) {
      if (settled) return;
      if (error?.code === 'cancelled') { await dropped(); return; }
      // The chat read otherwise than drawn when this was asked (`core.js` `heldForRead`): not sent, nor offered again.
      if (error?.code === 'changed') { await dropped(); poly.ui.toast(error.message); return; }
      settled = true;
      pendingEntry.cancel = null;
      const uncertain = error?.code === 'uncertain';
      if (made && (chatKeyOf() === startKey || poly.state.chatId === made)) {
        const kept = sel;
        await Promise.resolve(poly.openChat(made)).catch(() => {});
        if (poly.state.chatId === made) sel = kept;
      }
      if (flightEntry) giveBack(flightEntry, made, sending.filter(item => !item.refused));
      if (uncertain) {
        const retryKey = made
          ? JSON.stringify([project.id, made, fingerprintBody, sending.map(item => item.text ?? item.path ?? item.url)])
          : fingerprint;
        retry = { key: retryKey, id: requestId };
      }
      if (error.code === 'unavailable' && poly.state.chatId) poly.worktree.check();
      if (edits && error.status > 0 && !uncertain && editing?.turn === edits) editing = null;
      refusal = fromBox && error.status > 0 && !uncertain ? poly.ui.toast(error.message, { error: true })
        : view.fail(error.message, () => send({ continuing, offer, text: given, selection: chosen, plan, clearContext }));
    } finally {
      settled = true;
      pendingEntry.cancel = null;
      clearPending();
      if (sendingEntry && !sendingEntry.taken) {
        view.deleteSending(startKey, sendingEntry);
        if (made) view.deleteSending(made, sendingEntry);
      }
      view.render();
      if (chatKeyOf() === startKey || (made && poly.state.chatId === made)) focus();
    }
  }
  async function finishBackgroundSend(projectId, sentChat) {
    await shell.readProjects();
    if (poly.state.chatId === sentChat && poly.state.project?.id === projectId) await poly.newChat(projectId);
  }
  poly.commands.register('composer.submitInBackground', {
    title: 'Send in Background', key: '⌘⏎',
    run: () => {
      const inBox = document.activeElement === input || Boolean(rich?.dom.contains(document.activeElement));
      if (poly.state.chatId || off() || currentPending() || !inBox || sends(true) || comparing() || (!input.value.trim() && !attachments.length)) return false;
      return send({ background: true });
    },
  });
  // Stop interrupts the active CLI turn or cancels an in-flight POST /send (button, ⌘., and Esc).
  async function stop() {
    if (canCancelSend()) { currentPending().cancel(); return; }
    const chat = view.chat();
    const stopKey = chatKeyOf();
    // A turn drawn as running from what was kept of the chat is stopped once its read finds it still running (`core.js`
    // `heldForRead`).
    if (chat?.status !== 'running' || !stopKey || pendingByChat.has(stopKey)) return;
    const entry = { kind: 'stop' };
    pendingByChat.set(stopKey, entry);
    drawAction();
    try {
      await poly.post(view.chatPath(chat.id, 'stop'), {});
      view.announce('Stop requested. Waiting for the agent to finish stopping.');
    } catch (error) {
      view.fail(error, stop);
    } finally {
      if (pendingByChat.get(stopKey) === entry) pendingByChat.delete(stopKey);
      update();
      const at = document.activeElement;
      if (chatKeyOf() === stopKey && (!at || at === document.body || node.contains(at))) focus();
    }
  }

  // ---- Code review (`/review`) ---------------------------------------------------------------------------------------
  // Offers reviewing against a local base branch (`/api/git/branches`) or reviewing uncommitted changes via Codex's
  // native review (`POST …/review`, `ReviewInput`). Runs inline or in a new chat per Settings' "Review delivery"
  // (`review-delivery`, inline by default). Offered for idle Codex chats in a Git repository; Claude uses its own `/review`.
  const reviewOffered = () => sel.agent === 'codex' && Boolean(poly.state.project?.repo) && !running() && !missing();
  async function reviewMenu() {
    if (!reviewOffered() || currentPending() || off()) return;
    let list = null;
    let failed = false;
    try { list = await poly.get(`/api/git/branches?${view.scope()}`); } catch { failed = true; }
    const branches = Array.isArray(list?.branches) ? list.branches.filter(name => typeof name === 'string' && name) : [];
    const base = branches.length
      ? { label: 'Review against a base branch', items: branches.map(branch => ({ label: branch, detail: branch === list.current ? 'Current branch' : '', run: () => review({ type: 'baseBranch', branch }) })) }
      : { label: 'Review against a base branch', detail: failed ? 'Unable to load branches' : '', disabled: true };
    const ask = async (type, title, label) => {
      const field = make(type === 'custom' ? 'textarea' : 'input', 'input');
      field.setAttribute('aria-label', label); field.placeholder = label;
      const value = await shell.dialog({ title, body: field, submit: 'Review', onSubmit: () => {
        if (!field.value.trim()) throw new Error(`Enter ${label.toLowerCase()}`);
        return field.value.trim();
      } });
      if (value) review(type === 'commit' ? { type, sha: value } : { type, instructions: value });
    };
    poly.ui.menu(input, [{ heading: 'Code review' }, base, { label: 'Review uncommitted changes', run: () => review({ type: 'uncommittedChanges' }) },
      { label: 'Review a commit…', run: () => ask('commit', 'Review a commit', 'Commit hash') },
      { label: 'Custom review…', run: () => ask('custom', 'Custom review', 'Review instructions') }]);
  }
  async function review(target) {
    const revKey = chatKeyOf();
    if (!revKey || pendingByChat.has(revKey) || off() || !reviewOffered()) return;
    const delivery = poly.store.get('review-delivery', 'inline') === 'detached' ? 'detached' : 'inline';
    const entry = { kind: 'review' };
    let activeKey = revKey;
    pendingByChat.set(activeKey, entry);
    update();
    let made = null;
    try {
      await saves.catch(() => {});
      let chatId = poly.state.chatId;
      if (!chatId) {
        chatId = made = await poly.ensureChat();
        if (!chatId) throw new Error('This chat could not be made.');
        if (selOf === 'new' && poly.state.chatId === made) selOf = made;
        if (activeKey !== made && pendingByChat.get(activeKey) === entry) {
          pendingByChat.delete(activeKey);
          pendingByChat.set(made, entry);
          activeKey = made;
        }
      }
      const own = await ownSelection();
      if (!own) throw new Error('This chat could not be read.');
      const result = await poly.post(view.chatPath(chatId, 'review'), { ...own, target, delivery });
      view.announce(`${view.agentName(sel.agent)} is working.`);
      const opens = result?.chat && result.chat !== chatId ? result.chat : made;
      if (opens) await poly.openChat(opens);
    } catch (error) {
      if (made) await Promise.resolve(poly.openChat(made)).catch(() => {});
      poly.ui.toast(`Failed to start code review. ${error.message}`, { error: true });
    } finally {
      if (pendingByChat.get(revKey) === entry) pendingByChat.delete(revKey);
      if (activeKey !== revKey && pendingByChat.get(activeKey) === entry) pendingByChat.delete(activeKey);
      update();
    }
  }

  // ---- Pending mid-turn messages -------------------------------------------------------------------------------------
  // Because `ChatSummary.queued` clears when a turn ends without returning untaken messages (`src/engine.ts` `finish`),
  // each steered message is tracked locally alongside the chat draft (`{ id, text, turn, after }`) until its `message`
  // record arrives or its turn ends without taking it (at which point it restores to the composer). Before the send
  // responds, the text stays in the draft (`flight`); legacy entries without an id are left untouched.
  const keptKey = chatId => `waiting:${chatId}`;
  function keptOf(chatId) { const list = poly.store.get(keptKey(chatId), []); return Array.isArray(list) ? list.filter(entry => typeof entry?.text === 'string' && entry.text && typeof entry.id === 'string' && entry.id) : []; }
  const setKept = (chatId, list) => poly.store.set(keptKey(chatId), list.length ? list : undefined);
  // The conversation can be hidden when Take back, a tail read or an indexed receipt
  // settles a steer. Clear only that steer's acknowledged placeholder.
  function clearSteer(chatId, resolved) {
    const sending = view.sendingFor(chatId);
    if (!sending?.taken || !sending.id || !resolved.some(item => item?.id === sending.id)) return;
    view.deleteSending(chatId, sending);
    queueMicrotask(() => { if (view.chat()?.id === chatId) view.render(); });
  }
  // True in a Claude chat with pending user messages waiting to be taken (while its turn runs; Claude Code sends any left at
  // the turn's end itself).
  function waitingHere() {
    const chat = view.chat();
    return (chat?.turn || chat?.last)?.agent === 'claude' && (shell.chatSummary(chat.id)?.queued || []).length > 0;
  }
  // Recall pending messages (↑ or the Take back button): asks Claude Code to drop anything still buffered
  // (`POST …/take-back`) and restores those texts into the composer (or the chat's saved draft if navigated away).
  async function takeBack(chatId = poly.state.chatId) {
    if (!chatId || takingBack) return;
    takingBack = true;
    try {
      const result = await poly.post(view.chatPath(chatId, 'take-back'), {});
      const taken = Array.isArray(result?.taken) ? result.taken : [];
      setKept(chatId, keptOf(chatId).filter(entry => !taken.some(item => item?.id === entry.id)));
      clearSteer(chatId, taken);
      const texts = taken.map(item => item?.text).filter(Boolean);
      if (!texts.length) return;
      backInto(chatId, texts);
      if (chatId === poly.state.chatId) focus();
    } catch (error) {
      view.fail(error);
    } finally {
      takingBack = false;
    }
  }
  poly.on('take-back', chatId => takeBack(chatId));
  // Each kept message is judged by the turn it was sent in, whatever turn runs now: one whose record has come is dropped;
  // once that turn's end is among the chat's records, one with no record that is not listed as waiting goes back, given
  // to no agent. The engine writes a taken message's record before its turn's end and none after (`src/engine.ts`,
  // `taken` and `finish`), so a turn's end read among the records comes with every message it took. Judged only where
  // every record after its sending is read, so that one taken before the latest page of records is not given back; one
  // a summary still lists as waiting stays until a later one does not.
  // A long turn can outlive the live tail. Check the durable receipt and end together
  // before returning an apparently untaken steer. Re-read the pending list after the
  // request in case a newer update or Take back settled it meanwhile.
  const checkingSteers = new Set();
  async function checkSteers(chatId, turn) {
    if (!turn || checkingSteers.has(turn)) return;
    checkingSteers.add(turn);
    try {
      const { rows } = await view.turnRecords(chatId, turn, 'prompts');
      if (takingBack) return;
      const ended = rows.some(row => row.type === 'turn-end');
      const written = new Set(rows.filter(row => row.type === 'message').map(row => row.id));
      const queued = new Set((shell.chatSummary(chatId)?.queued || []).map(item => item?.id));
      const kept = keptOf(chatId);
      const resolved = kept.filter(entry => entry.turn === turn && (written.has(entry.id) || (ended && !queued.has(entry.id))));
      if (!resolved.length) return;
      clearSteer(chatId, resolved);
      setKept(chatId, kept.filter(entry => !resolved.includes(entry)));
      const back = resolved.filter(entry => !written.has(entry.id)).map(entry => entry.text);
      if (back.length) { backInto(chatId, back); poly.ui.toast(wentBack(back.length)); }
    } catch (error) { view.fail(error, () => checkSteers(chatId, turn)); }
    finally { checkingSteers.delete(turn); }
  }
  function settleKept(chat, records, ends) {
    const kept = keptOf(chat.id);
    if (!kept.length) return [];
    const written = new Set(records.filter(record => record.type === 'message' && record.role === 'user').map(record => record.id));
    const queued = new Set((shell.chatSummary(chat.id)?.queued || []).map(item => item?.id));
    const first = records[0]?.seq ?? 1;
    const stay = [];
    const back = [];
    for (const entry of kept) {
      if (written.has(entry.id)) continue;
      const read = !poly.state.more || first <= (Number(entry.after) || 0) + 1;
      if (read && ends.has(entry.turn) && !queued.has(entry.id)) back.push(entry.text);
      else {
        stay.push(entry);
        if (!read && !queued.has(entry.id)) checkSteers(chat.id, entry.turn);
      }
    }
    if (stay.length !== kept.length) {
      clearSteer(chat.id, kept.filter(entry => !stay.includes(entry)));
      setKept(chat.id, stay);
    }
    return back;
  }

  // ---- Queued follow-ups ---------------------------------------------------------------------------------------------
  // Backed directly by the engine (`ChatSummary.followUps`, stored in the chat log, drained on turn end, paused on Stop
  // or failed start); the page keeps no duplicate queue. New entries stay in the saved draft until acknowledged.
  const followUps = () => {
    const list = view.chat() ? shell.chatSummary(view.chat().id)?.followUps : null;
    return Array.isArray(list) ? list.filter(item => item?.id) : [];
  };
  const followUpPath = (chatId, id, action) => view.chatPath(chatId, `follow-ups/${enc(id)}/${action}`);
  async function queue() {
    const chat = view.chat();
    const text = composedText().trim();
    if (dispatchAppCommand(text)) return;
    const qKey = chatKeyOf();
    if (!qKey || pendingByChat.has(qKey) || off() || !chat || (!text && !attachments.length)) return;
    const chatId = chat.id;
    const sending = attachments.slice();
    const entry = { kind: 'queue' };
    pendingByChat.set(qKey, entry);
    const flightEntry = takeOff(draftKey());
    update();
    try {
      const body = text ? { text } : {};
      const images = sending.filter(item => typeof item.text !== 'string');
      if (images.length) {
        body.images = await upload(chatId, images);
        body.imageNames = images.map(item => item.name);
      }
      await poly.post(view.chatPath(chatId, 'follow-ups'), body);
      landed(flightEntry);
      view.announce('Queued.');
    } catch (error) {
      giveBack(flightEntry, null, sending.filter(item => !item.refused));
      poly.ui.toast(error.message, { error: true });
    } finally {
      if (pendingByChat.get(qKey) === entry) pendingByChat.delete(qKey);
      update();
      if (chatKeyOf() === qKey) focus();
    }
  }
  // One request on one row at a time, its buttons disabled meanwhile.
  async function onFollowUp(item, run) {
    const chatId = view.chat()?.id;
    if (!chatId || followUpBusy) return;
    followUpBusy = item.id;
    drawFollowUps();
    try { await run(chatId); } catch (error) { view.fail(error); } finally {
      followUpBusy = null;
      update();
    }
  }
  async function resumeFollowUps() {
    const chatId = view.chat()?.id;
    if (!chatId || followUpBusy) return;
    followUpBusy = 'resume';
    drawFollowUps();
    try { await poly.post(view.chatPath(chatId, 'follow-ups/resume'), {}); } catch (error) { view.fail(error); } finally {
      followUpBusy = null;
      update();
    }
  }
  function drawFollowUps() {
    const chat = view.chat();
    const list = followUps();
    const summary = chat ? shell.chatSummary(chat.id) : null;
    const paused = Boolean(summary?.followUpsPaused) && list.length > 0;
    const pausedReason = paused ? (summary?.followUpsPausedReason === 'restart' ? 'restart' : 'interrupted') : null;
    const isRunning = chat?.status === 'running';
    const steerable = isRunning && Boolean(chat.turn?.steerable) && !off();
    const canSend = !isRunning && !off() && !missing();
    const interrupts = isRunning && view.isAcp(chat.turn?.agent) && !off() && !missing();
    const key = JSON.stringify([chat?.id, list, paused, pausedReason, steerable, canSend, interrupts, followUpBusy, off()]);
    if (key === followUpsDrawn) return;
    followUpsDrawn = key;
    followUpList.hidden = !list.length;
    followUpList.replaceChildren(...followUpRows(view, {
      list, paused, pausedReason, steerable, canSend, interrupts, disabled: Boolean(followUpBusy) || off(),
      resume: () => resumeFollowUps(), send: sendFollowUp, edit: editFollowUp, remove: deleteFollowUp,
      sendNow: item => onFollowUp(item, chatId => poly.post(followUpPath(chatId, item.id, 'send-now'), {})),
      // "Open in side chat": moves the queued message and its images out of the queue as the opening question of a new
      // side chat (`final-conversation/side.js` `openSideIn`).
      side: (item, tool) => ((item.text || item.images?.length) && poly.commands.list().find(command => command.id === 'openSideChat')?.enabled
        ? tool('panel-right', 'Open in side chat', () => onFollowUp(item, chatId => import('./final-conversation/side.js')
          .then(module => module.openSideIn(view, {
            send: item.text, images: (item.images || []).map((file, at) => ({ file, name: item.imageNames?.[at] })),
            take: () => poly.post(followUpPath(chatId, item.id, 'delete'), {}),
          }))))
        : null),
    }));
  }
  // Drawn as its chat's summary comes, which may be before the records that follow it.
  poly.on('summary', summary => { if (summary?.id && summary.id === poly.state.chatId) { drawFollowUps(); drawRemote(); syncFooterVisibility(); } });
  // ---- Remote Control ------------------------------------------------------------------------------------------------
  // State comes from `ChatSummary.remote`; toggling calls the CLI's `remote_control` via the engine and reports refusals
  // in the CLI's own words.
  function remoteOf() { return poly.state.chatId ? shell.chatSummary(poly.state.chatId)?.remote || null : null; }
  // True while Remote Control is connected or connecting; `failed` and `policy_disabled` are terminal states surfaced by
  // the chat notice. While active, the footer badge stays visible and offers Disconnect.
  function remoteActive() {
    const remote = remoteOf();
    return Boolean(remote?.on || (remote?.state && !['failed', 'policy_disabled'].includes(remote.state)));
  }
  // Show the badge both when connected and while connecting (`state: 'connecting'`) so `/remote-control` gives immediate
  // feedback and allows disconnecting before the CLI answers.
  function drawRemote() {
    const remote = remoteOf();
    const isRemoteClient = poly.state.remoteSession?.remote === true;
    remoteChip.hidden = !remoteActive() || (isRemoteClient && !remote?.url);
    if (remoteChip.hidden) return;
    const state = remote.state && !/^(connected|ready|active)$/i.test(remote.state) ? String(remote.state) : '';
    const words = state ? `Remote Control · ${state.charAt(0).toUpperCase()}${state.slice(1)}` : 'Remote Control';
    if (remoteWord.textContent !== words) remoteWord.textContent = words;
    remoteChip.title = remote.url ? `${words}: ${remote.url}` : words;
    remoteChip.setAttribute('aria-label', words);
  }
  function openRemote() {
    const remote = remoteOf();
    const isRemoteClient = poly.state.remoteSession?.remote === true;
    poly.ui.menu(remoteChip, [
      { label: 'Open in browser', disabled: !remote?.url, run: () => Promise.resolve(poly.open('browser', { url: remote.url })).catch(view.fail) },
      ...(!isRemoteClient ? ['-', { label: 'Disconnect', run: () => setRemote(false) }] : []),
    ]);
  }
  // Failures during connection are already surfaced as a chat notice from the engine, so avoid duplicating them with a
  // toast; only pre-flight refusals (e.g. no Claude session yet) show a toast here.
  async function setRemote(on) {
    const chatId = poly.state.chatId;
    if (!chatId) return false;
    try { await poly.post(view.chatPath(chatId, 'remote-control'), { on }); }
    catch (error) { view.fail(error.message); }
    return true;
  }

  // ---- Edit the last message -----------------------------------------------------------------------------------------
  // Clicking Edit on the last user message loads that turn's user messages and images into the composer ahead of any
  // draft; submitting calls `POST …/edit` to withdraw the turn and resend. Cancelling restores the prior draft if the
  // loaded text was not modified. Only eligible for an idle chat's last non-rewound `send` turn (not Continue, auto
  // limit switches, agent-initiated turns, imports, or reviews; matches `src/engine.ts` `deliver`).
  function lastTurnMessages(records = poly.state.records || []) {
    const chat = view.chat();
    if (!chat || chat.status === 'running') return [];
    const undone = new Set(records.filter(record => record.type === 'rewind-undo').map(record => record.rewind));
    const withdrawn = Array.isArray(view.chat()?.withdrawn) ? new Set(view.chat().withdrawn)
      : new Set(records.filter(record => record.type === 'rewind' && !(record.by && undone.has(record.by))).map(record => record.turn));
    const last = records.findLast(record => record.type === 'turn' && !withdrawn.has(record.turn));
    if (last?.cause !== 'send') return [];
    return records.filter(record => record.type === 'message' && record.role === 'user' && record.turn === last.turn);
  }
  async function edit() {
    const chat = view.chat();
    if (!chat || chat.status === 'running' || currentPending() || off() || missing()) return false;
    let messages = lastTurnMessages();
    if (!messages.length && chat.last?.cause === 'send') {
      try {
        const { rows } = await view.turnRecords(chat.id, chat.last.turn, 'prompts');
        const now = view.chat();
        if (now?.id !== chat.id || now.last?.turn !== chat.last.turn || now.status === 'running' || now.archived || currentPending() || off() || missing() || editing) return false;
        messages = lastTurnMessages(rows);
      } catch (error) { view.fail(error); return false; }
    }
    if (!messages.length) return false;
    const texts = messages.map(message => message.text).filter(Boolean);
    const items = messages.flatMap(message => keptImages(chat.id, message.images, message.imageNames));
    const before = { text: input.value, items: attachments.slice() };
    putBack(texts, items);
    editing = { chat: chat.id, turn: messages[0].turn, before, text: input.value, items: attachments.slice() };
    update();
    focus();
    return true;
  }
  function cancelEdit() {
    if (!editing) return;
    const { before, text, items } = editing;
    editing = null;
    if (input.value === text && attachments.length === items.length && items.every((item, at) => attachments[at] === item)) {
      input.value = before.text;
      rich?.setText(before.text);
      attachments = before.items;
      drawAttachments();
      edited();
    }
    update();
    focus();
  }
  function drawEdit() {
    const chat = view.chat();
    if (editing && pendingKind() !== 'send' && (editing.chat !== chat?.id || chat.status === 'running' || chat.last?.turn !== editing.turn)) editing = null;
    editBar.hidden = !editing;
    if (!editing) { editBar.replaceChildren(); return; }
    if (editBar.childElementCount) return;
    editBar.append(svg('pencil'), make('span', 'edit-bar-words', 'Editing your last message'), button('btn btn-small', 'Cancel', () => cancelEdit()));
  }

  // ---- Reconciling pending messages at turn end ----------------------------------------------------------------------
  // Inspect each tracked mid-turn message against its target turn's `turn-end` record (covering Stop, failure, limit
  // switch, process exit, or app quit uniformly). Untaken messages return to the composer with a notice; skipped while an
  // explicit Take back request is in flight.
  function settle() {
    const chat = view.chat();
    if (!chat || chat.id !== watched || takingBack) return;
    const records = poly.state.records || [];
    const ends = new Set(records.filter(record => record.type === 'turn-end').map(record => record.turn));
    const texts = settleKept(chat, records, ends);
    if (!texts.length) return;
    putBack(texts);
    poly.ui.toast(wentBack(texts.length));
  }

  // ---- Permissions menu and ACP selectors ----------------------------------------------------------------------------
  // The chat's agent's own modes, in its CLI's words and order (`permissionItems`), after CLI settings; Codex's Plan
  // below them. Remains usable while a turn runs: the engine applies live mode changes when supported by the CLI, or on
  // the next turn.
  function openPermissions() {
    if (locked() || away() || held()) return;
    // An ACP agent's mode in the permissions control's place (`acpMode`): each mode it offers, the one it runs checked
    // (with none picked, the one it starts with), a divider, then Full access. Its modes that run without asking
    // (`AgentInfo.fullModes`) are Full access in its own words, asked once as it is (`confirmFull`). A Read only or
    // Plan it carries, under them while on.
    const own = acpMode();
    if (own) {
      const picked = sel.options?.[own.selector.id] || null;
      const carried = acpCarried();
      const checked = carried?.over || picked || own.standard;
      const name = view.agentName(sel.agent);
      const items = own.choices(picked).filter(item => item.value !== null || !own.standard)
        .map(item => ({ label: item.label, detail: item.detail, checked: checked === item.value, run: async () => {
          if (fullMode(item.value) && item.value !== picked && !(await confirmFull(name))) return;
          pickMode(own, item.value);
        } }));
      const on = [...(carried?.read ? [{ label: 'Read only', checked: true, run: () => setReadOnly(false) }] : []),
        ...(carried?.plan ? [{ label: 'Plan', checked: true, run: () => setPlan(false) }] : [])];
      // Full access where it is the agent's launch setting; off in its own plan or read-only mode while chosen, greyed and
      // saying so (`launchBarred`), back on at its next mode.
      const barred = sel.approval === 'full' ? launchBarred() : null;
      const back = own.standard && own.standard !== barred ? ` · back on when ${own.word(own.standard)} is picked` : '';
      const full = launchFull()
        ? [{ label: CHOICE_WORD.full, detail: barred ? `Off in ${own.word(barred)} mode${back}` : 'Every tool runs without asking', checked: launchOn(), disabled: Boolean(barred),
          run: async () => { if (!launchOn() && !(await confirmFull(name))) return; setLaunchFull(own, !launchOn()); } }] : [];
      poly.ui.menu(permissions, [...items, ...(full.length ? ['-', ...full] : []), ...(on.length ? ['-', ...on] : [])]);
      return;
    }
    const agent = sel.agent;
    poly.ui.menu(permissions, permissionItems(agent, sel, { ...modeFacts(), fullShown: true, agentName: view.agentName(agent), pick: async patch => {
      // Full access (Claude's Bypass permissions, Codex's Full Access, Antigravity's Full access): its first pick on this
      // Mac asks once (`confirmFull`), as Codex does.
      if (patch.approval === 'full' && sel.approval !== 'full' && !(await confirmFull(view.agentName(agent)))) return;
      if (sel.agent !== agent) return;
      Object.assign(sel, patch); save();
    } }));
  }
  // Read only carried into an ACP agent whose modes are its own (`acpCarried`), turned off from its chip or menu.
  function setReadOnly(on) {
    if (locked() || away() || held()) return;
    sel.access = on ? 'read' : 'edit';
    save();
  }
  // What decides which of the agent's modes are offered now (`offeredModes`): its CLI's settings as read, whether Full
  // access was turned on here once (`confirmFull`: ⇧Tab reaches it only after that; the menu always lists it), and, for
  // Claude, whether the chat's model supports auto mode by Claude Code's own test (`supportsAutoMode`).
  const modeFacts = () => ({ cli: cliPermissions(sel.agent), fullShown: fullAccessConfirmed(poly.store), autoModel: sel.agent === 'claude' ? picker.autoMode(sel.agent, sel.model) : null });
  // ⇧Tab cycles each CLI's own modes as its own ⇧Tab does: Claude Code's Manual → Accept edits → Plan → Bypass permissions
  // (once Full access was turned on here, `confirmFull`) → Auto (where available), from the mode in force, also mid-turn;
  // Antigravity's Default → Accept edits → Auto → Plan (→ Full access once turned on here); Codex toggles its Plan while
  // idle, as its collaboration mode cycles; any other ACP agent its own modes (Pi its effort).
  function cycleMode() {
    if (held()) return false;
    // An agent whose own app's ⇧Tab cycles its effort (Pi, `AgentInfo.cycle`): its effort, from the level it runs.
    if (view.agents().find(item => item.id === sel.agent)?.cycle === 'thought_level') {
      const said = currentPending() || away() || noAgent() ? null : picker.cycleEffort();
      if (said) view.announce(said);
      return Boolean(said);
    }
    // An ACP agent's modes, in its own order, as OpenCode's own ⇧Tab cycles its agents (`agent_cycle_reverse`): from the
    // one it runs, its Full-access ones (`fullMode`) only once Full access was turned on here (`confirmFull`), as Claude's.
    const own = currentPending() || away() || noAgent() ? null : acpMode();
    if (own) {
      const picked = sel.options?.[own.selector.id] || null;
      const values = own.selector.options.map(option => option.value).filter(value => !fullMode(value) || fullAccessConfirmed(poly.store) || value === picked);
      const at = values.indexOf(acpCarried()?.over || picked || own.standard || '');
      const next = values[(at + 1) % values.length];
      if (!next) return false;
      pickMode(own, next);
      view.announce(own.word(next));
      return true;
    }
    if (currentPending() || away() || !hasNativeControls(sel.agent) || noAgent()) return false;
    if (sel.agent === 'codex') {
      if (running()) return false;
      setPlan(!sel.plan);
      view.announce(sel.plan ? 'Plan mode on' : 'Plan mode off');
      return true;
    }
    // From the mode the session is in where it reports another than the choice (put in it by a plan's approval, or
    // Remote Control), as Claude Code cycles from its own; where a running turn kept its mode against the choice, from the choice.
    const live = sel.agent === 'claude' ? view.chat()?.agents?.claude : null;
    const inForce = live && !live.kept ? live.mode || null : null;
    const next = nextMode(sel.agent, sel, { ...modeFacts(), inForce });
    if (!next) return false;
    Object.assign(sel, next.patch);
    save();
    view.announce(next.row.label);
    return true;
  }
  // Shared CLI default-permissions cache (`final-compose/permissions.js`).
  onCliPermissions(() => update());
  function cliPermissions(agent) {
    if (!hasNativeControls(agent)) return null;
    const project = poly.state.project;
    return getCliPermissions(poly, agent, { connection: project?.connection || null, projectId: project?.id || null });
  }
  // ACP selectors: its live session's while its process runs, else its settings list's (`picker.acpSettings`, read
  // without a session and kept from its sessions' reports), so they show before the first message and after its process
  // ends. The model lives in the model menu, the effort the effort control shows in the effort control, the mode in the
  // permissions control's place (`acpMode`); any other select option is a chip beside the model.
  function acpSelectors() {
    if (!view.isAcp(sel.agent)) return [];
    const live = liveSelectors();
    if (live.length || sel.agent === 'antigravity') return live;
    return picker.acpSettings(sel.agent)?.selectors || [];
  }
  // The chat's live selectors where they are the chosen agent's: they are its saved agent's process's (`engine.ts`
  // `selectors`), so a switch not yet saved shows the new agent's settings list, not the last agent's session.
  function liveSelectors() {
    const chat = view.chat();
    const owner = chat?.selection?.agent ?? settingsForHost(view.connection())?.start?.agent;
    return chat && owner === sel.agent ? chat.selectors || [] : [];
  }
  // An ACP agent's mode selector, with what it starts with, what its session runs and its values' names; null for none.
  function acpMode() { return picker.acpMode(sel.agent, liveSelectors()); }
  // Read only, Plan and a permission choice for an ACP agent whose mode is its own (carried over from another agent, or
  // Plan by `/plan`): each runs as the agent's own mode for it (`AgentInfo.modes`), which the engine applies over the mode
  // picked (`src/acp.ts` `modeFor`: Read only's, else Plan's, else the choice's, none falling back to another); `mode` null
  // where the agent has none for it, so that it is not applied. `over`, the mode they run, else null (the pick runs).
  // Null for any other agent.
  function acpCarried() {
    if (!isGenericAcp(sel.agent)) return null;
    const modes = infoOf(sel.agent)?.modes || {};
    const read = sel.access === 'read' ? { mode: modes.read || null } : null;
    const plan = sel.plan ? { mode: modes.plan || null } : null;
    // A Codex profile of the person's runs as Manual for any other agent (`src/permission-modes.ts`).
    const level = profileId(sel.approval) ? 'manual' : sel.approval;
    const approval = Object.hasOwn(CHOICE_WORD, level) ? { mode: modes[level] || null, word: CHOICE_WORD[level] } : null;
    return { read, plan, approval, over: (read || plan || approval)?.mode || null };
  }
  // A mode chosen in the agent's own list, or by ⇧Tab: a Read only or Plan that runs as one of its modes gives way to it,
  // as they are the same control of the agent's; one it has no mode for stays, for the agents that have one.
  // A launch Full access stays chosen through its own read-only or plan mode, off while that is picked (`launchOn`), and
  // on again at the next mode, as the engine runs it.
  function pickMode(own, value) {
    const carried = acpCarried();
    if (carried?.read?.mode) sel.access = 'edit';
    if (carried?.plan?.mode) sel.plan = false;
    if (carried?.approval?.mode) sel.approval = 'cli';
    return setOption(own.selector.id, value);
  }
  // Full access on or off for an agent whose Full access is its launch setting (`launchFull`): on, Read only and Plan
  // off, and a pick of its own read-only or plan mode given back to its default.
  function setLaunchFull(own, on) {
    if (locked() || away() || held()) return;
    if (!on) { sel.approval = 'cli'; save(); return; }
    Object.assign(sel, { access: 'edit', plan: false, approval: 'full' });
    if (launchBarred()) setOption(own.selector.id, null);
    else save();
  }
  // The permissions control showing an ACP agent's mode: the one it runs with the box's choices (Read only's or Plan's
  // own mode, else the pick, else "Default (<its own>)"); while its session runs another (its own change, or a choice
  // the next turn takes, as Claude's "· {mode} chosen"), that one first. A mode in `fullModes` in force is Full access's
  // warning colour.
  function drawMode(own) {
    const carried = acpCarried();
    const picked = sel.options?.[own.selector.id] || null;
    const expected = carried?.over || picked || own.standard || null;
    const word = carried?.over ? own.word(carried.over) : own.words(picked).chosen;
    const now = own.now && own.now !== expected ? own.word(own.now) : '';
    const launch = launchOn();
    const barred = sel.approval === 'full' && launchBarred();
    const shown = now || (launch ? `${word} · ${CHOICE_WORD.full}` : word);
    if (permissionWord.textContent !== shown) permissionWord.textContent = shown;
    const chosen = now ? `· ${word} chosen` : '';
    if (permissionNow.textContent !== chosen) permissionNow.textContent = chosen;
    permissionNow.hidden = !chosen;
    permissions.classList.toggle('differs', Boolean(now));
    permissions.classList.toggle('full', !now && (launch || fullMode(expected)));
    const name = view.agentName(sel.agent);
    const why = carried?.read ? (carried.read.mode ? ' (Read only)' : ` · Read only isn’t applied: ${name} has no read-only mode`)
      : carried?.plan ? (carried.plan.mode ? ' (Plan)' : ` · Plan isn’t applied: ${name} has no plan mode`)
        : carried?.approval?.mode ? ` (${carried.approval.word})` : '';
    permissions.title = `${own.selector.name}: ${now ? `${now} · ${word} chosen` : word}${why}${launch ? ` · ${CHOICE_WORD.full}` : barred ? ` · ${CHOICE_WORD.full} off in this mode` : ''} · ⇧Tab`;
  }
  // The Read only and Plan chips of an ACP agent whose mode is its own: the agent's mode each runs as in its tooltip; one
  // it has no mode for in the warning colour, saying so, never hidden (`acpCarried`).
  function drawCarried(chip, carried, { word, none, own, native }) {
    const name = view.agentName(sel.agent);
    const label = !carried ? native
      : carried.mode ? `${word}: ${name}’s ${own ? own.word(carried.mode) : picker.optionName(carried.mode, '')} mode · turn off`
        : `${word} isn’t applied: ${name} has no ${none} mode · turn off`;
    chip.classList.toggle('unmet', Boolean(carried) && !carried.mode);
    if (chip.title !== label) { chip.title = label; chip.setAttribute('aria-label', label); }
  }
  function drawSelectors() {
    const covered = sel.agent === 'antigravity' ? ['model', 'thought_level', 'mode'] : ['model', 'mode'];
    // The effort control's own (the first thought level, Orca's and the protocol's one effort), never a chip as well.
    const effort = isGenericAcp(sel.agent) ? acpSelectors().find(item => item.category === 'thought_level') : null;
    const list = acpSelectors().filter(item => !covered.includes(item.category) && item !== effort);
    // Usable while a turn runs, as the permissions control is: a pick is saved on the chat and the agent takes it by its
    // own `session/set_config_option` before its next prompt (`src/acp.ts` `apply`).
    const chips = list.map(selector => {
      const value = sel.options?.[selector.id] || selector.current;
      const name = value ? picker.optionName(selector.options.find(option => option.value === value)?.name || value, selector.name) : 'Default';
      const chip = button('composer-chip', '', () => {
        if (locked() || away()) return;
        poly.ui.menu(chip, selector.options.map(option => ({ label: picker.optionName(option.name, selector.name), detail: option.description || '', checked: option.value === value, run: () => setOption(selector.id, option.value) })));
      });
      chip.append(make('span', '', `${selector.name}: ${name}`), svg('chevron-down'));
      chip.title = `${selector.name}: ${name}`;
      chip.setAttribute('aria-haspopup', 'menu');
      chip.disabled = locked() || away();
      return chip;
    });
    selectors.replaceChildren(...chips);
  }

  // ---- Context gauge: active turn's agent, or the selected agent when idle ------------------------------------------
  function drawContext() {
    const chat = view.chat();
    context.draw(chat, chat?.status === 'running' ? chat.turn.agent : sel.agent);
  }

  // ---- Plan usage ring and session cost ------------------------------------------------------------------------------
  // Ring for the target agent's tightest quota window, powered by the shared `usage.js` (`poly.usage`) store and polling.
  const leftOf = used => Math.max(0, Math.min(100, Math.round(100 - used)));
  const offPlan = usage.offPlan;

  // Off-plan or ACP session cost/token figure displayed in place of the plan ring (reported verbatim by the CLI).
  function spendFigure(agent, connection) {
    const spend = view.chat()?.agents?.[agent]?.spend;
    if (!spend) return null;
    const name = view.agentName(agent);
    // An ACP agent's: its session's cost only where it is a real pay-as-you-go figure, never on a plan (`usage.reported`).
    if (isGenericAcp(agent)) {
      const cost = usage.reported(view.chat(), agent, connection)?.cost;
      return cost ? { text: cost, title: `${name}'s figure for this session.` } : null;
    }
    if (view.isAcp(agent)) return spend.cost ? { text: money(spend.cost), title: `${name}'s figure for this session.` } : null;
    // On a maker's plan (`Spend.plan`), no figure: a plan is never priced per token.
    if (spend.plan || !offPlan(agent, connection)) return null;
    if (spend.unpriced) return { text: 'Cost unknown', title: `Claude Code has no price for ${spend.unpriced}.` };
    if (spend.cost) return { text: money(spend.cost), title: 'Claude Code’s estimate for this session, at list price. Not a bill.' };
    if (typeof spend.tokens === 'number') return { text: `${short(spend.tokens)} tokens`, title: 'Codex’s token count for this session. Codex reports no cost.' };
    return null;
  }
  let ringAgent = null;
  function drawRing() {
    // No agent installed (`noAgent`): no ring or figure, which would name an agent that is not there.
    if (noAgent()) { figure.hidden = true; ring.hidden = true; return; }
    // At a usage limit, highlight the exhausted window on the ring.
    const limited = limitAgent();
    const agent = limited || sel.agent;
    const connection = view.connection();
    const shown = spendFigure(agent, connection);
    figure.hidden = !shown;
    if (shown) {
      if (figure.textContent !== shown.text) figure.textContent = shown.text;
      figure.title = shown.title;
      figure.setAttribute('aria-label', `${shown.text}. ${shown.title}`);
    }
    // Always open the shared cross-machine usage popup on click (including from the off-plan cost figure). An agent with
    // no plan usage of its own (every ACP agent but Antigravity) has no ring: its context is the gauge beside it, what it
    // runs on the model control's words, its pay-as-you-go cost the figure.
    ring.hidden = Boolean(shown) || isGenericAcp(agent);
    drawUsage();
    if (ring.hidden) return;
    if (ringAgent !== agent) { ringAgent = agent; ringDial.replaceChildren(view.mark(agent), ringInner); }
    const row = limited ? hitWindow(agent) : usage.tightest(view.windowsFor(agent, agent === sel.agent ? sel.model : view.chat()?.agents?.[agent]?.model));
    const failed = hasNativeControls(agent) ? usage.unreachable(agent, connection) : null;
    ring.dataset.level = row ? usage.level(row) : failed ? 'error' : 'none';
    ring.dataset.error = failed ? 'true' : '';
    ring.dataset.stale = failed && row ? 'true' : '';
    // Window name shown ahead of the remaining percentage in the status bar.
    ring.dataset.window = row?.name || '';
    ring.style.setProperty('--left', String(row ? leftOf(row.used) / 100 : 0));
    const share = row && typeof row.used === 'number' ? `${leftOf(row.used)}%` : '';
    if (ringShare.textContent !== share) ringShare.textContent = share;
    ringShare.hidden = !share;
    // Inside the ring two figures at most: a full ring says 100 by itself, and keeps the logo.
    const inner = share && leftOf(row.used) < 100 ? String(leftOf(row.used)) : '';
    if (ringInner.textContent !== inner) ringInner.textContent = inner;
    let title;
    if (failed) {
      const lastAt = row ? usage.checked(agent, connection) : null;
      const head = row
        ? [failed.message, lastAt ? `Last checked ${poly.ui.time(lastAt)}` : '', usage.leftText(row), usage.resetText(row)].filter(Boolean).join(' · ')
        : failed.message;
      title = failed.detail && failed.detail !== failed.message ? `${head}\n${failed.detail}` : head;
    } else {
      // No window: the maker's plan it is on (`Spend.plan`), "Pay per token", a reason the agent gave, or its name alone (no
      // ring for an ACP agent but Antigravity).
      const plan = view.chat()?.agents?.[agent]?.spend?.plan || null;
      const words = row
        ? [usage.leftText(row), usage.resetText(row)].filter(Boolean).join(' · ')
        : plan || (offPlan(agent, connection) ? 'Pay per token' : usage.note(agent, connection));
      title = words ? `${view.agentName(agent)}: ${words}` : view.agentName(agent);
    }
    ring.title = title;
    ring.setAttribute('aria-label', `Usage remaining. ${title.replace(/\n/g, ' ')}`);
  }

  // ---- Cross-machine usage popup -------------------------------------------------------------------------------------
  // Available from the composer ring even when the right panel is closed, reusing `usage.js` `drawGroups` (local agents
  // first, then each remote machine) with a Refresh trigger and persisted fold state (`usage-popup`).
  const usagePop = make('div', 'picker-popover usage-popover');
  usagePop.setAttribute('popover', 'auto');
  usagePop.setAttribute('role', 'dialog');
  usagePop.setAttribute('aria-label', 'Usage remaining');
  const usageChecked = make('span', 'usage-pop-checked');
  let usageShown = [];
  const usageRefresh = usage.refreshButton();
  poly.on('lists', () => drawUsage());
  const usageHead = make('div', 'usage-pop-head');
  usageHead.append(make('span', 'usage-pop-title', 'Usage remaining'), usageChecked, usageRefresh);
  const usageBody = make('div', 'usage-pop-body');
  usagePop.append(usageHead, usageBody);
  node.append(usagePop);
  let usageAnchor = ring;
  const usageOpen = () => usagePop.matches(':popover-open');
  const usageFolded = { ...(poly.store.get('usage-popup', null)?.folded || {}) };
  const usageFold = (key, shut) => {
    if (shut) usageFolded[key] = true; else delete usageFolded[key];
    poly.store.set('usage-popup', { folded: { ...usageFolded } });
    drawUsage();
  };
  function drawUsage() {
    if (!usageOpen()) return;
    usageShown = usage.usageGroups();
    const words = usage.checkedWords(usageShown);
    if (usageChecked.textContent !== words) usageChecked.textContent = words;
    usage.drawRefresh(usageRefresh, usageShown);
    usage.drawGroups(usageBody, usageShown, { folded: usageFolded, onFold: usageFold });
    placeUsage();
  }
  // Position above its anchor control, right-aligned and clamped inside the window.
  function placeUsage() {
    const anchor = (usageAnchor?.offsetParent ? usageAnchor : null)?.getBoundingClientRect() || form.getBoundingClientRect();
    const width = Math.min(340, window.innerWidth - 24);
    usagePop.style.width = `${width}px`;
    usagePop.style.left = `${Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12))}px`;
    usagePop.style.top = 'auto';
    usagePop.style.bottom = `${window.innerHeight - anchor.top + 8}px`;
    usagePop.style.maxHeight = `${Math.max(160, anchor.top - 20)}px`;
  }
  function openUsage(from = null) {
    if (usageOpen()) { usagePop.hidePopover(); return true; }
    usageAnchor = from || (!ring.hidden ? ring : figure);
    usagePop.tabIndex = -1;
    usagePop.showPopover();
    usageAnchor.setAttribute('aria-expanded', 'true');
    drawUsage();
    usagePop.focus({ preventScroll: true });
    return true;
  }
  usagePop.addEventListener('toggle', () => {
    if (usageOpen()) return;
    usageAnchor?.setAttribute('aria-expanded', 'false');
    if (usagePop.contains(document.activeElement) || document.activeElement === document.body) usageAnchor?.focus();
  });
  window.addEventListener('resize', () => { if (usageOpen()) placeUsage(); });

  // ---- Primary action button (Send / Queue / Stop) and responsive bar fitting ----------------------------------------
  // Shows Send with text, Stop when running with an empty box, or Send/Queue plus Stop when running with text (respecting
  // "Follow-up behavior" and the configured Stop shortcut).
  const stopWords = () => { const key = poly.commands.keyLabel('chat.stop'); return key ? `Stop ${key}` : 'Stop'; };
  function drawAction() {
    const chat = view.chat();
    const turn = chat?.status === 'running' ? chat.turn : null;
    const hasMessage = Boolean(input.value.trim()) || attachments.length > 0;
    const pKind = pendingKind();
    const cancellingSend = canCancelSend();
    const stopping = cancellingSend || (Boolean(turn) && !hasMessage);
    // Style the composer and Send button distinctly for `!` shell commands before execution, or Compare broadcast.
    const shell = !stopping && shellMode();
    const localReason = broadcastLocalReason();
    const comparePicks = comparing();
    const picks = stopping || shell ? null : comparePicks;
    const canCast = Boolean(broadcast?.canBroadcast?.());
    const effectiveBroadcast = !comparePicks && Boolean(broadcast?.isActive?.()) && canCast && !localReason;
    const hasImages = attachments.some(item => typeof item.text !== 'string');
    const peerCount = broadcast?.peerCount?.() || 2;
    form.classList.toggle('shell-mode', shell);
    form.classList.toggle('broadcast-on', effectiveBroadcast && !stopping && !shell);
    action.dataset.mode = stopping ? 'stop' : 'send';
    action.replaceChildren(svg(stopping ? 'stop' : shell ? 'terminal' : 'send'));
    if (cancellingSend) {
      action.title = currentPending().cancelling ? 'Cancelling…' : 'Cancel sending (Esc)';
      action.disabled = currentPending().cancelling;
    } else if (stopping) {
      action.title = pKind === 'stop' ? 'Stopping…' : stopWords();
      action.disabled = Boolean(pKind) || Boolean(view.unconfirmed?.());
    } else if (picks) {
      // Send starts the comparison (VS Code's "Run N Attempts"); a pick that takes no images keeps it off while one is in.
      const command = sendKey() === 'cmd' || (sendKey() === 'cmd-multiline' && multiline());
      const gone = missing();
      const blocked = hasImages ? [...new Set(picks.map(pick => imagelessName(pick.agent)).filter(Boolean))] : [];
      const imagelessMsg = blocked.length ? `${listNames(blocked)} ${blocked.length === 1 ? 'doesn’t' : 'don’t'} take images` : null;
      action.title = pKind === 'send' ? 'Sending…' : gone ? gone.words : imagelessMsg
        || `Compare ${picks.length} agents ${command ? '⌘⏎' : '⏎'}${turn ? ' · forks from the last completed reply' : ''}`;
      action.disabled = off() || Boolean(pKind) || !hasMessage || Boolean(gone) || noAgent() || Boolean(imagelessMsg);
    } else if (effectiveBroadcast) {
      const command = sendKey() === 'cmd' || (sendKey() === 'cmd-multiline' && multiline());
      const gone = missing();
      const blocked = blockedBroadcastImages();
      const imagelessMsg = blocked.length
        ? `${listNames(blocked)} ${blocked.length === 1 ? 'doesn’t' : 'don’t'} accept images — remove the image or turn off All ${peerCount}`
        : null;
      action.title = pKind === 'send'
        ? 'Sending…'
        : gone ? gone.words
        : imagelessMsg || `Send to all ${peerCount} compare panes (${command ? '⌘⏎' : '⏎'}) · Send to this pane only (⇧⌘⏎)`;
      action.disabled = off() || Boolean(pKind) || !hasMessage || Boolean(gone) || noAgent() || Boolean(imagelessMsg);
    } else {
      const command = sendKey() === 'cmd' || (sendKey() === 'cmd-multiline' && multiline());
      const gone = missing();
      const queueing = returnQueues();
      const other = tabWords();
      const verb = shell ? (turn && queueing ? 'Queue command' : 'Run command') : !turn ? 'Send' : queueing ? 'Queue' : 'Steer';
      // Images in the box for an agent that takes none (`AgentInfo.prompt.image`): nothing goes until they are removed,
      // as the agent would refuse the whole message.
      const imageless = !unsettled() && hasImages ? imagelessName(sel.agent) : null;
      const castHint = canCast && !localReason && !imageless ? ` · All ${peerCount} (⇧⌘⏎)` : '';
      action.title = pKind === 'send' ? 'Sending…' : gone ? gone.words : imageless ? `${imageless} doesn’t take images` : `${verb} ${command ? '⌘⏎' : '⏎'}${other ? ` · ${other} ⇥` : ''}${castHint}`;
      action.disabled = off() || Boolean(pKind) || !hasMessage || Boolean(gone) || noAgent() || Boolean(imageless);
    }
    action.setAttribute('aria-label', action.title);
    stopButton.hidden = !turn || !hasMessage || cancellingSend;
    if (!stopButton.hidden) {
      stopButton.title = pKind === 'stop' ? 'Stopping…' : stopWords();
      stopButton.setAttribute('aria-label', stopButton.title);
      stopButton.disabled = Boolean(pKind) || Boolean(view.unconfirmed?.());
    }
    broadcast?.onStateChange?.({
      localOnly: Boolean(localReason || comparePicks),
      localReason: localReason || (comparePicks ? 'Comparing picked models' : null),
      hasImages,
      editing: editing !== null,
    });
  }
  // Progressively fold secondary toolbar labels to icons when the composer narrows (`fitBar`, shared with side chats).
  // Skip redundant reflows during stream ticks when bar contents and visibility have not changed; resizes still trigger `fit`.
  let lastFitSig = '';
  const fitSignature = () => {
    let flags = '';
    for (const child of controls.children) flags += child.hidden ? '0' : '1';
    for (const child of actions.children) flags += child.hidden ? '0' : '1';
    return `${flags}:${bar.textContent}`;
  };
  function fit() {
    if (!bar.isConnected || !bar.clientWidth) return;
    fitBar(bar, controls);
    lastFitSig = fitSignature();
  }
  // The row's end too: plan usage's share coming or going beside its ring changes what the controls have.
  if (typeof ResizeObserver === 'function') { const watch = new ResizeObserver(fit); watch.observe(bar); watch.observe(actions); }

  // Adopt the chat's persisted selection (e.g. when switching chats or when plan approval leaves plan mode) unless a local
  // selection save is in flight. Invoked by `conversation.js` `render` before drawing turns so Continue/fork controls
  // reflect the chat's actual agent rather than the previously viewed chat's.
  function syncSelection() {
    const chat = view.chat();
    if (!sel || (chat && (selOf !== chat.id || (saving === 0 && JSON.stringify(chat.selection || null) !== seen)))) adopt();
  }
  function update() {
    const chat = view.chat();
    syncSelection();
    settle();
    drawEdit();
    const project = poly.state.project;
    const turn = chat?.status === 'running' ? chat.turn : null;
    const machine = view.away();
    input.disabled = off();
    // Refresh an open `/` menu whenever a turn starts/ends or the selected agent changes.
    if (mention.open && (mention.kind === 'command' || mention.kind === 'skill') && mention.read !== null && mention.read !== commandsFor()) {
      mention.ticket += 1;
      mention.reading.delete('commands');
      Object.assign(mention, { commands: null, note: null });
      readCommands();
      drawMention();
    }
    // Name the target agent in the placeholder so an upcoming harness switch is obvious before sending. When a remote
    // machine is disconnected, keep the standard placeholder because the disconnect banner above already explains why
    // (remote folders read as unavailable in `src/engine.ts`).
    // While the chat's own selection is read (`unsettled`), its agent is its summary's (the last turn's), and the
    // selection's controls are drawn blank: the box holds no selection of this chat to show.
    const waiting = unsettled();
    const named = waiting ? shell.chatSummary(poly.state.chatId)?.agent || sel.agent : sel.agent;
    for (const node of [picker.trigger, picker.effort, selectors, permissions, readOnly, planMode, ring, figure]) node.toggleAttribute('data-unsettled', waiting);
    const ordinary = `Ask ${view.agentName(named)} to do anything`;
    if (machine) input.placeholder = ordinary;
    else if (!poly.state.chatId && project?.available === false) input.placeholder = 'This project folder was deleted or moved';
    // What to do is said once, in the panel under the box, where its buttons are; the box says only why it is off.
    else if (noAgent()) input.placeholder = 'No agent installed';
    else if (!waiting && missingDefault()) input.placeholder = `${view.agentName(sel.agent)} isn’t installed here. Choose an agent.`;
    // Distinct placeholder text while editing the last message or while Plan mode is active.
    else if (editing) input.placeholder = 'Edit message';
    // The agents the model menu compares, as the box names the one it sends to.
    else if (!waiting && picker.comparePicks()) input.placeholder = `Ask ${listNames([...new Set(picker.comparePicks().map(pick => view.agentName(pick.agent)))])} to do anything`;
    // An ACP agent's Plan only where it runs as a mode of the agent's own (`acpCarried`).
    else if (sel.plan && !waiting && (!isGenericAcp(sel.agent) || Boolean(acpCarried()?.plan?.mode))) input.placeholder = 'Describe your task to generate a plan...';
    else if (broadcast?.isActive?.() && !broadcastLocalReason()) input.placeholder = `Follow up to all ${broadcast.peerCount?.() || 2} panes…`;
    else input.placeholder = ordinary;
    input.setAttribute('aria-label', `Message ${view.agentName(named)}`);
    attach.disabled = off();
    // Files and folders go in as paths for every agent; an agent that takes no images says so before one is picked.
    const imageless = imagelessName(named);
    const attachWords = imageless ? `Attach files and folders · ${imageless} doesn’t take images` : 'Attach files and folders';
    if (attach.title !== attachWords) { attach.title = attachWords; attach.setAttribute('aria-label', attachWords); }
    // While the target chat's selection has not been loaded yet, keep selection-bound controls hidden (`data-unsettled`)
    // and disabled without overwriting them with stale or default labels.
    if (waiting) {
      permissions.disabled = true;
      readOnly.disabled = true;
      planMode.disabled = true;
    } else {
      // Show the chosen mode in its CLI's words (or, under CLI settings, the mode they start in: "Bypass permissions (CLI)").
      // Hidden along with the Read only and Plan chips when no agent is installed (`noAgent`).
      const controls = hasNativeControls(sel.agent) && !noAgent();
      const own = noAgent() ? null : acpMode();
      permissions.hidden = !controls && !own;
      if (own) drawMode(own);
      const cliInfo = sel.approval === 'cli' ? cliPermissions(sel.agent) : null;
      // What Codex offers decides how Approve for me shows (`modeRow`); read only where that is the choice.
      const offers = cliInfo || (controls && sel.agent === 'codex' && sel.approval === 'auto' ? cliPermissions(sel.agent) : null);
      const chosenRow = modeRow(sel.agent, sel, offers);
      const word = chosenWord(sel.agent, sel, offers);
      // When the live session's active mode differs from the selected mode (e.g. a mid-turn change couldn't apply live, or
      // an approval card switched the session mode), display the live mode first with a warning highlight:
      // "Accept edits · Manual chosen" (using "chosen" rather than "next turn" since an approval-granted mode
      // persists across turns until explicitly repicked in `src/engine.ts` `select`).
      const inForce = !controls ? null : view.chat()?.agents?.[sel.agent]?.mode || null;
      const nowName = inForce ? reportedWord(inForce) : '';
      // If a mid-turn permissions change could not apply to the running turn (`agents[agent].kept`), keep the chosen mode
      // label and append "now {mode}" beside it.
      const kept = !controls ? null : view.chat()?.agents?.[sel.agent]?.kept || null;
      const keptName = kept ? modeRow(sel.agent, kept, offers)?.label || (kept.approval === 'cli' ? CLI_SETTINGS : '') : '';
      const shown = keptName ? word : nowName || word;
      if (!own && permissionWord.textContent !== shown) permissionWord.textContent = shown;
      const chosenWords = keptName ? `· now ${keptName}` : nowName ? `· ${word} chosen` : '';
      if (!own && permissionNow.textContent !== chosenWords) permissionNow.textContent = chosenWords;
      if (!own) permissionNow.hidden = !chosenWords;
      if (!own) permissions.classList.toggle('differs', Boolean(keptName || nowName));
      // Highlight Full access (icon and label) in the warning colour so it stays unmistakable even when narrow layouts
      // collapse the control to icon-only; plan mode, where it is the agent's mode, is named in the control (`plan`). An ACP
      // agent's own mode control is drawn by `drawMode`.
      const shownFull = !keptName && nowName ? inForce === 'bypassPermissions' : chosenRow?.value === 'full' || (!chosenRow && sel.approval === 'cli' && !keptName && !nowName && isCliFull(cliInfo));
      if (!own) permissions.classList.toggle('full', controls && shownFull);
      permissions.classList.toggle('plan', !own && controls && !keptName && !nowName && chosenRow?.value === 'plan');
      permissions.disabled = locked() || away();
      // Its key named on hover where it cycles these modes, as T3 Code's tooltip names its own ("Permissions · {key}").
      if (!own) permissions.title = `Permissions: ${keptName ? `${word} · now ${keptName}` : nowName ? `${nowName} · ${word} chosen` : word}${sel.agent === 'claude' || sel.agent === 'antigravity' ? ' · ⇧Tab' : ''}`;
      // Codex's Plan as a chip while on; an ACP agent's Read only and Plan as well, as the mode of its own each runs as, or
      // said not to apply where it has none (`drawCarried`). Claude's and Antigravity's Plan is named in the control itself.
      const carried = noAgent() ? null : acpCarried();
      readOnly.hidden = !carried || sel.access !== 'read';
      readOnly.disabled = locked() || away();
      drawCarried(readOnly, carried?.read, { word: 'Read only', none: 'read-only', own, native: 'Read only: turn off' });
      planMode.hidden = !sel.plan || !(carried || (controls && !planIsMode(sel.agent)));
      planMode.disabled = locked() || away();
      drawCarried(planMode, carried?.plan, { word: 'Plan', none: 'plan', own, native: 'Plan mode: turn off' });
      drawSelectors();
      // While the model menu compares without this box's agent, its permissions and choices name none of the comparison's.
      if (picker.comparePicks()?.every(pick => pick.agent !== sel.agent)) {
        permissions.hidden = true;
        readOnly.hidden = true;
        planMode.hidden = true;
        selectors.replaceChildren();
      }
      drawRing();
    }
    drawHint();
    drawStart();
    drawWhere();
    drawRemote();
    drawPins();
    syncFooterVisibility();
    rich?.refresh();
    drawBar();
    drawTrust();
    drawAccess();
    drawFollowUps();
    drawPlan();
    drawLimit();
    drawContext();
    drawAction();
    picker.update();
    if (fitSignature() !== lastFitSig) fit();
  }
  // Re-evaluate missing/restored project folders when the project list refreshes.
  poly.on('index', () => update());
  function route() {
    adopt();
    // Starting branch selection applies only to the draft chat for its project.
    if (poly.state.chatId || startBranch?.project !== poly.state.project?.id) startBranch = null;
    // A message of this chat still on its way stays out of its box: its answer puts it back if it was refused.
    const flying = flightFor(draftKey());
    input.value = flying ? stripped(flying) : String(poly.store.get(draftKey(), '') || '');
    rich?.setText(input.value);
    recall = null;
    recalling = null;
    closePrompts(false);
    resize();
    const texts = poly.store.get(`${draftKey()}:texts`, []);
    attachments = [...(Array.isArray(texts) ? texts : []).filter(item => typeof item?.text === 'string' && !flying?.items.some(other => other.name === item.name && other.text === item.text)), ...draftImages(draftKey())];
    drawAttachments();
    closeMention();
    retry = null;
    editing = null;
    watched = poly.state.chatId;
    followUpsDrawn = null;
    // Migrate any legacy client-side `held:` drafts back into the composer once and clear them.
    const held = watched ? poly.store.get(`held:${watched}`, null) : null;
    if (Array.isArray(held)) {
      poly.store.set(`held:${watched}`, undefined);
      const entries = held.filter(entry => typeof entry?.text === 'string' && entry.text);
      const items = entries.flatMap(entry => (Array.isArray(entry.attachments) ? entry.attachments : []).map(item => ({ name: item?.name || 'image', type: item?.type || '', url: item?.url || '', path: item?.path || '' })));
      if (entries.length) { putBack(entries.map(entry => entry.text), items); poly.ui.toast(wentBack(entries.length)); }
    }
    picker.close();
    update();
  }

  return Object.assign(self, {
    picker, update, syncSelection, route, send, stop, fill, insert, comment, dragOver, drop, dragEnd, edit, moveChat, take, restoreMessage, unrestoreMessage, resize,
    exportDraft, clearDraftIfMatches, setCompareFooter, setBroadcastHandler, refreshBroadcast,
    busy: () => Boolean(currentPending()),
    pending: () => pendingKind(),
    canCancelSend,
    // Codex's `/memories` picker for a chat by its id (`showMemories`).
    memories: chatId => showMemories(chatId),
    // Whether this composer holds any draft text or in-memory image attachments for `chatId`.
    holds: chatId => draftKey() === `draft:${chatId}` && (attachments.length > 0 || input.value.trim() !== ''),
  });
}
import { settingsForHost, rememberHostSettings } from './core.js';
