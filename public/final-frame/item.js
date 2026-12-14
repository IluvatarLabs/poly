// A background command's tab and its output (`background.js` `openItem`), loaded when its tab is first shown. A
// command's output follows as it grows, and one that failed offers "Ask the agent", putting its output in the composer
// unsent. A sub-agent's tab is an agent session drawn as the chat is (`final-conversation/side.js` `mountSubagent`), not
// this log view.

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
    const text = String(body.textContent || '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
    const kept = text.split('\n').slice(-200).join('\n');
    const fence = '`'.repeat(Math.max(3, ...(kept.match(/`+/g) || []).map(run => run.length + 1)));
    if (!poly.composer?.insert) { poly.ui.toast('Open the chat to ask its agent'); return; }
    poly.composer.insert(`\`${String(now.title || '').trim()}\` failed:\n${fence}text\n${kept}\n${fence}\n`);
    poly.composer.focus?.();
  }
  const drawHead = () => {
    const now = current();
    // Its name and its state: its tab's mark already says it is a command, so no word says it again.
    const parts = [make('span', 'item-name', now.title || nameOf(now))];
    parts.push(make('span', 'item-state', STATE_WORD[now.state] || now.state));
    if (now.kind === 'command' && now.cwd) parts.at(-1).title = now.cwd;
    const tools = make('span', 'item-tools');
    if (live() && now.stoppable) tools.append(button('btn btn-small', 'Stop', () => stopTask(now)));
    else if (live() && now.kind === 'command') {
      const members = active().filter(item => item.kind === 'command' && !item.stoppable && item.sub === now.sub);
      tools.append(button('btn btn-small', 'Stop all', () => stopAll(now.sub ? { sub: now.sub } : {}, members)));
    }
    if (now.kind === 'command' && now.state === 'failed') tools.append(button('btn btn-small', 'Ask the agent', () => askAgent(now)));
    parts.push(tools);
    head.replaceChildren(...parts);
    // Spinner on the tab while the item runs.
    if (poly.tabs.has(id)) poly.tabs.update(id, { busy: live() });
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
      // An answer that has not changed leaves the tab as it is.
      const key = JSON.stringify(answer ?? null);
      if (key !== shown) {
        shown = key;
        body.replaceChildren(answer ? make('pre', 'item-output', answer) : make('p', 'item-empty', 'No output yet'));
      }
      if (atEnd) element.scrollTop = element.scrollHeight;
    } catch (error) {
      // A failed read keeps what is on screen and says why under it, until a read succeeds; with nothing read yet,
      // its words alone.
      failure?.remove();
      failure = make('p', 'item-empty', error.message);
      if (shown === null) body.replaceChildren(failure); else body.append(failure);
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
