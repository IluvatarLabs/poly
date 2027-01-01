// A background command's tab and its output (`background.js` `openItem`), loaded when its tab is first shown. A
// command's output follows as it grows, and one that failed offers "Ask the agent", putting its output in the composer
// unsent. A sub-agent's tab is an agent session drawn as the chat is (`final-conversation/side.js` `mountSubagent`), not
// this log view.

import { keepSame } from '../core.js';
import { fenced } from '../terminals.js';

export function mountItem(context, host) {
  const { view, poly, make, button, enc, task, id, chatId, nameOf, stopped, stopTask, stopAll, active, tasksPath, tabs, opened, follow, STATE_WORD } = context;
  const element = make('div', 'wb-fill item-tab');
  const head = make('div', 'item-head');
  const body = make('div', 'item-body');
  element.append(head, body);
  host.classList.add('item-host');
  host.append(element);
  let reading = false;
  let again = false;
  let last = task;
  let shown = null;
  let outputNode = null;
  let lastBusy = null;
  let failure = null;
  // The view keeps to the end of the output while the reader is at the end, and stays where the reader scrolled up
  // to. It is the reader's own scrolling that says which, so a tab hidden and shown again keeps it.
  let atEnd = true;
  element.addEventListener('scroll', () => { if (element.clientHeight) atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < 16; });
  // An item the chat no longer lists has ended and offers no Stop: it keeps the ended state it was last listed with,
  // else reads "stopped" where the user stopped it from the page, else "done".
  const current = () => {
    const listed = poly.state.chatId === chatId ? (view.chat()?.background || []).find(item => item.id === task.id) : null;
    if (listed) return (last = listed);
    const state = ['done', 'failed', 'stopped'].includes(last.state) ? last.state : stopped.has(task.id) ? 'stopped' : 'done';
    if (state === 'stopped' && last.state !== 'stopped') last = { ...last, state };
    return { ...last, state, stoppable: false };
  };
  const live = () => ['running', 'waiting'].includes(current().state);
  // "Ask the agent" on a command that failed: the command and its last output in the box, unsent.
  function askAgent(now) {
    if (!poly.composer?.insert) { poly.ui.toast('Open the chat to ask its agent'); return; }
    poly.composer.insert(`\`${String(now.title || '').trim()}\` failed:\n${fenced(body.textContent, 200)}`);
    poly.composer.focus?.();
  }
  const drawHead = () => {
    const now = current();
    const running = ['running', 'waiting'].includes(now.state);
    // Its name and its state: its tab's mark already says it is a command, so no word says it again.
    const parts = [make('span', 'item-name', now.title || nameOf(now))];
    parts.push(make('span', 'item-state', STATE_WORD[now.state] || now.state));
    if (now.kind === 'command' && now.cwd) parts.at(-1).title = now.cwd;
    const tools = make('span', 'item-tools');
    if (running && now.stoppable) tools.append(button('btn btn-small', 'Stop', () => stopTask(current())));
    else if (running && now.kind === 'command') {
      tools.append(button('btn btn-small', 'Stop all', () => {
        const cur = current();
        const members = active().filter(item => item.kind === 'command' && !item.stoppable && item.sub === cur.sub);
        stopAll(cur.sub ? { sub: cur.sub } : {}, members);
      }));
    }
    if (now.kind === 'command' && now.state === 'failed') tools.append(button('btn btn-small', 'Ask the agent', () => askAgent(current())));
    parts.push(tools);
    keepSame(head, parts);
    // Spinner on the tab while the item runs (update only on actual transition so the spinner never resets).
    if (running !== lastBusy && poly.tabs.has(id)) {
      lastBusy = running;
      poly.tabs.update(id, { busy: running });
    }
  };
  const read = async () => {
    if (poly.state.chatId !== chatId) return;
    if (reading) { again = true; return; }
    reading = true;
    again = false;
    drawHead();
    try {
      const answer = (await poly.get(tasksPath(chatId, `${enc(task.id)}/output`))).text;
      failure?.remove();
      failure = null;
      // An answer that has not changed leaves the tab as it is; streaming appends mutate the existing text node so
      // active text selection survives live polls.
      const key = JSON.stringify(answer ?? null);
      if (key !== shown) {
        shown = key;
        if (answer) {
          if (!outputNode || !outputNode.isConnected) {
            outputNode = make('pre', 'item-output', answer);
            body.replaceChildren(outputNode);
          } else {
            const text = outputNode.firstChild;
            if (text?.nodeType === Node.TEXT_NODE) {
              if (answer.startsWith(text.data)) text.appendData(answer.slice(text.data.length));
              else text.data = answer;
            } else outputNode.textContent = answer;
          }
        } else {
          outputNode = null;
          body.replaceChildren(make('p', 'item-empty', 'No output yet'));
        }
      }
      if (atEnd) element.scrollTop = element.scrollHeight;
    } catch (error) {
      // A failed read keeps what is on screen and says why under it, until a read succeeds; with nothing read yet,
      // its words alone.
      failure?.remove();
      failure = make('p', 'item-empty', error.message);
      if (shown === null) { outputNode = null; body.replaceChildren(failure); } else body.append(failure);
    } finally {
      reading = false;
      drawHead();
      if (again) read();
      follow();
    }
  };
  tabs.set(id, { chatId, read, live, drawHead });
  read();
  return () => { tabs.delete(id); opened.delete(id); };
}
