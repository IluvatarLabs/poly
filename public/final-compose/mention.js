// Lazy-loaded data and row rendering for the @, /, $, #, and ! completion popovers: `composer.js` owns the list state
// and container and loads this module on first use.
import { shell } from '../core.js';
import { baseName, bare } from '../composer.js';

export function mentionParts({ view, textBeforeCaret, selection, poly, mention, closeMention, drawMention, missing, mentionList, make, input, enc, commandsFor, commandsKey, button, chooseMention, subagentMentions, picker, appCommands }) {
  // ---- Unified caret completion list: @ mentions, / commands, $ skills, # / ! issue & PR references ---------------
  // @: project files from the engine's filtered file search. Files in the chat's own folder insert as relative paths;
  // files in other project folders insert as absolute paths and show their folder name. Matches in the chat's own folder
  // appear first. Below files, grouped under section headings: folders (inserted with a trailing "/", like shell
  // completion); other chats on the same machine by title (inserted as their log's absolute path, `ChatSummary.log`, so
  // the agent can read them); agent models (`model-picker.js`, `mentionModels`, selecting a model switches to it and
  // removes the typed token); in a Codex chat, enabled skills (inserted as `$name`, matching Codex's
  // `collect_explicit_skill_mentions`) and installed plugins (`GET …/plugins`, inserted as `[@{name}](plugin://{id})`,
  // matching Codex's `collect_explicit_plugin_ids`); and the active agent's MCP servers (`GET …/mcp`).
  // /: at the start of a message, lists the active agent's slash commands, fetched each time the list opens. Choosing one
  // inserts "/{name} " at the start without sending until the user submits. Poly's own app commands appear first and run
  // immediately when chosen.
  // $: in a Codex chat, a word starting with "$" lists Codex skills unless it looks like a currency amount ("$5", "$10k.");
  // valid skill names follow Codex's mention character rules (`is_mention_name_char`).
  // #, !: references an issue or pull/merge request by number. A word starting with "#" (GitHub issue/PR) or "!" (GitLab
  // MR) followed by digits lists open items newest-first via the user's `gh` or `glab` (`GET /api/git/references`).
  // Choosing one keeps "#12" in the text and attaches the item's details as a removable chip (`GET /api/git/reference`).
  const MONEY = /^\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*$/;
  function updateMention() {
    const before = textBeforeCaret();
    const caret = before === null ? 0 : before.length;
    // A "/" anywhere but the message's start is text; a space closes completion. Send still dispatches app commands.
    const slash = before === null ? null : /^\/([^\s/]*)$/.exec(before);
    const dollar = before === null || slash || selection().agent !== 'codex' ? null : /(^|\s)\$([A-Za-z0-9_:-]*)$/.exec(before);
    const skill = dollar && !MONEY.test(dollar[2]) ? dollar : null;
    const ref = before === null || slash || skill ? null : /(^|\s)([#!])(\d{0,10})$/.exec(before);
    const foundQuoted = before === null || slash || skill || ref ? null : /(^|\s)@"([^"@\n]*)$/.exec(before);
    const found = foundQuoted || (before === null || slash || skill || ref ? null : /(^|\s)@([^\s@]*)$/.exec(before));
    if ((!slash && !skill && !ref && !found) || !poly.state.project) { if (mention.open) closeMention(); return; }
    const kind = slash ? 'command' : skill ? 'skill' : ref ? 'reference' : 'at';
    const query = slash ? slash[1] : skill ? skill[2] : ref ? ref[3] : found[2];
    const start = caret - query.length - (foundQuoted ? 2 : 1);
    if (start !== mention.start || kind !== mention.kind) { closeMention(); mention.start = start; mention.kind = kind; }
    mention.open = true;
    mention.query = query.toLowerCase();
    if (kind === 'reference') { mention.sigil = ref[2]; readReferences(); drawMention(); return; }
    if (kind !== 'at') { readCommands(); drawMention(); return; }
    // A chat whose worktree is missing lists no files: show its status message in the list without querying the engine.
    if (missing()) { mention.items = []; mentionList.replaceChildren(make('p', 'mention-note', missing().words)); mentionList.hidden = false; input.removeAttribute('aria-activedescendant'); return; }
    readFiles();
    if (selection().agent === 'codex') { readCommands(); readPlugins(); }
    readServers();
    drawMention();
  }
  // Most list sections are fetched once per open; files and folders query the engine's indexed search (`GET /api/files/search`,
  // top 50 files and top 20 folders) debounced 120 ms after typing, holding the previous results until the next response
  // arrives. Matches from the chat's own folder appear first, followed by other project folders in engine order.
  let asked = null;
  let searches = 0;
  let searchTimer = null;
  function readFiles() {
    const query = mention.query;
    if (asked && asked.ticket === mention.ticket && asked.query === query) return;
    const first = !asked || asked.ticket !== mention.ticket;
    asked = { ticket: mention.ticket, query };
    clearTimeout(searchTimer);
    const ticket = mention.ticket;
    const run = ++searches;
    const search = (kind, limit) => poly.get(`/api/files/search?${view.scope()}&query=${enc(query)}&kind=${kind}&limit=${limit}`);
    const ask = () => Promise.all([search('file', 50), search('directory', 20)]).then(([files, folders]) => {
      if (ticket !== mention.ticket || run !== searches) return;
      mention.paths = foundIn(files, 'file');
      mention.folders = foundIn(folders, 'directory');
      drawMention();
    }, error => { if (ticket === mention.ticket && run === searches) { closeMention(); view.fail(error); } });
    if (first) ask(); else searchTimer = setTimeout(ask, 120);
  }
  // Format entries of one kind: relative paths for the chat's folder, absolute paths (with folder label) for others;
  // folders append a trailing "/", like shell completion.
  function foundIn(answer, kind) {
    const take = (list, root, folder) => (Array.isArray(list) ? list : [])
      .filter(entry => entry?.kind === kind && typeof entry.path === 'string' && entry.path.replace(/\/+$/, ''))
      .map(entry => {
        const path = entry.path.replace(/\/+$/, '');
        const text = root ? `${root}/${path}` : path;
        return kind === 'directory' ? { kind: 'folder', path, text: `${text}/`, folder } : { path, text, folder };
      });
    return [...take(answer?.entries, '', ''), ...(Array.isArray(answer?.others) ? answer.others : []).flatMap(other => {
      const root = String(other?.folder || '').replace(/\/+$/, '');
      return take(other?.entries, root, other?.name || baseName(root));
    })];
  }
  // MCP servers for the target agent; failures leave the list empty.
  function readServers() {
    const chatId = poly.state.chatId;
    if (!chatId || mention.servers || mention.reading.has('servers')) return;
    const ticket = mention.ticket;
    const agent = selection().agent;
    mention.reading.add('servers');
    const take = names => {
      if (ticket !== mention.ticket) return;
      mention.reading.delete('servers');
      mention.servers = names;
      drawMention();
    };
    poly.get(view.chatPath(chatId, 'mcp')).then(answer => take([...new Set((Array.isArray(answer) ? answer : [])
      .filter(server => server?.agent === agent && typeof server.name === 'string' && server.name).map(server => server.name))]), () => take([]));
  }
  // Codex's installed plugins for the chat's folder (`plugin/installed`); skipped for unsaved chats since the endpoint
  // requires a chat id, and failures leave the list empty.
  function readPlugins() {
    const chatId = poly.state.chatId;
    if (!chatId || mention.plugins || mention.reading.has('plugins')) return;
    const ticket = mention.ticket;
    mention.reading.add('plugins');
    const take = list => {
      if (ticket !== mention.ticket) return;
      mention.reading.delete('plugins');
      mention.plugins = list;
      drawMention();
    };
    poly.get(view.chatPath(chatId, 'plugins')).then(answer => take((Array.isArray(answer) ? answer : [])
      .filter(plugin => typeof plugin?.id === 'string' && plugin.id && typeof plugin.name === 'string' && plugin.name)), () => take([]));
  }
  // Open issues and pull/merge requests for the folder, fetched once while the list stays open; if no `gh`/`glab` host
  // is readable, display the reason in the list.
  function readReferences() {
    if (mention.references || mention.reading.has('references')) return;
    const ticket = mention.ticket;
    mention.reading.add('references');
    const take = (items, note) => {
      if (ticket !== mention.ticket) return;
      mention.reading.delete('references');
      mention.references = items;
      mention.note = note;
      drawMention();
    };
    poly.get(`/api/git/references?${view.scope()}&query=`).then(
      result => take((Array.isArray(result?.items) ? result.items : []).filter(item => Number.isSafeInteger(item?.number)), result?.reason || null),
      error => take([], error.message),
    );
  }
  function readCommands() {
    if (mention.commands || mention.reading.has('commands')) return;
    const agent = selection().agent;
    const chatId = poly.state.chatId;
    const where = chatId ? view.chatPath(chatId, 'commands') : `/api/projects/${enc(poly.state.project.id)}/commands`;
    const ticket = mention.ticket;
    const key = commandsKey();
    mention.reading.add('commands');
    mention.read = commandsFor();
    const take = (commands, note) => {
      if (ticket !== mention.ticket) return;
      mention.reading.delete('commands');
      mention.commands = commands;
      mention.note = note;
      drawMention();
    };
    poly.get(`${where}?agent=${enc(agent)}`).then(result => {
      const commands = (Array.isArray(result?.commands) ? result.commands : [])
        .map(command => ({ ...command, name: bare(command?.name), aliases: (Array.isArray(command?.aliases) ? command.aliases : []).map(bare) }))
        .filter(command => command.name);
      // Cache the agent's advertised command names across list closes for this chat and agent (`composer.js` `cliOffers`);
      // if the fetch fails, leave Poly's own commands intact.
      mention.offered = { key, names: new Set(commands.flatMap(command => [command.name, ...command.aliases].map(name => name.toLowerCase()))) };
      take(commands, result?.note || null);
    }, () => take([], `Couldn’t load ${view.agentName(agent)}’s commands`));
  }
  const noteRow = text => make('p', 'mention-note', text);
  const headingRow = text => { const node = make('p', 'mention-heading', text); node.setAttribute('role', 'presentation'); return node; };
  // One row of the list: an option, lit while active, chosen by a click that leaves the focus in the box; a disabled one
  // is drawn and not chosen.
  function optionRow(entry, index, parts, disabled = false) {
    const active = !disabled && index === mention.active;
    const row = button(`mention-row${active ? ' active' : ''}`, '', () => chooseMention(entry));
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(active));
    if (disabled) row.disabled = true;
    else row.id = `${mentionList.id}-${index}`;
    row.addEventListener('mousedown', event => event.preventDefault());
    row.append(...parts);
    return row;
  }
  // A file or a folder: its name, then where it is; anything else: its name, where it is, what it is.
  function entryRow(entry, index) {
    if (!entry.kind || entry.kind === 'folder') {
      const cut = entry.path.lastIndexOf('/');
      const where = [entry.folder, cut >= 0 ? entry.path.slice(0, cut) : ''].filter(Boolean).join('/');
      const name = `${entry.path.slice(cut + 1)}${entry.kind === 'folder' ? '/' : ''}`;
      const row = optionRow(entry, index, [make('span', 'mention-name', name), make('span', 'mention-folder', where)]);
      if (entry.folder) row.title = entry.text;
      return row;
    }
    const parts = entry.kind === 'model' ? [view.mark(entry.agent)] : [];
    parts.push(make('span', 'mention-name', entry.name));
    if (entry.where) parts.push(make('span', 'mention-folder', entry.where));
    if (entry.description) parts.push(make('span', 'mention-description', entry.description));
    const row = optionRow(entry, index, parts);
    row.title = entry.description || entry.text || entry.name;
    return row;
  }
  // Other chats on the project's machine whose title matches the query, newest first (when their log path is available);
  // omitted until at least one character is typed.
  function chatsMatching() {
    const query = mention.query;
    if (!query) return [];
    const machine = poly.state.project?.connection || null;
    const found = [];
    for (const project of poly.state.projects || []) {
      if ((project.connection || null) !== machine) continue;
      for (const chat of project.chats || []) {
        if (chat.id === poly.state.chatId || chat.empty || typeof chat.log !== 'string' || !chat.log) continue;
        const title = String(chat.title || 'New chat');
        if (title.toLowerCase().includes(query)) found.push({ kind: 'chat', name: title, where: project.name, text: chat.log, at: String(chat.updatedAt || '') });
      }
    }
    return found.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);
  }
  // Codex's enabled skills matching the query (prefix matches first, then substring matches).
  function skillsMatching() {
    const query = mention.query;
    const skills = (mention.commands || []).filter(command => command.skill);
    const begins = skills.filter(command => command.name.toLowerCase().startsWith(query));
    const holds = skills.filter(command => !begins.includes(command) && command.name.toLowerCase().includes(query));
    return [...begins, ...holds].map(command => ({ kind: 'skill', name: `$${command.name}`, text: `$${command.name}`, description: command.description || '' }));
  }
  function atRows() {
    const query = mention.query;
    const servers = (mention.servers || []).filter(name => !query || name.toLowerCase().includes(query)).map(name => ({ kind: 'mcp', name, text: name }));
    const plugins = selection().agent === 'codex' ? (mention.plugins || []).filter(plugin => !query || plugin.name.toLowerCase().includes(query))
      .map(plugin => ({ kind: 'plugin', name: plugin.name, text: `[@${plugin.name}](plugin://${plugin.id})`, description: plugin.id })) : [];
    const sections = [
      ['Files', (mention.paths || []).slice(0, 50)],
      ['Folders', (mention.folders || []).slice(0, 20)],
      ['Chats', chatsMatching()],
      ['Agents', [...subagentMentions(query), ...picker.mentionModels(query)]],
      ['Skills', selection().agent === 'codex' ? skillsMatching().slice(0, 20) : []],
      ['Plugins', plugins.slice(0, 20)],
      ['MCP servers', servers.slice(0, 20)],
    ];
    mention.items = sections.flatMap(([, list]) => list);
    mention.active = Math.min(mention.active, Math.max(0, mention.items.length - 1));
    const rows = mention.paths ? [] : [noteRow('Loading…')];
    let index = 0;
    for (const [title, list] of sections) {
      if (!list.length) continue;
      rows.push(headingRow(title), ...list.map(entry => entryRow(entry, index++)));
    }
    if (!rows.length) rows.push(noteRow('No results'));
    return rows;
  }
  // Issue/PR rows ("#12", title, state) matching the typed number prefix. If the typed number is not in the open list
  // (e.g. closed or older), offer a direct lookup row fetched on selection.
  function referenceRows() {
    const query = mention.query;
    const merge = mention.sigil === '!';
    const word = item => (item.kind === 'merge' ? '!' : '#');
    const listed = (mention.references || []).filter(item => (item.kind === 'merge') === merge && String(item.number).startsWith(query));
    const typed = query && !listed.some(item => String(item.number) === query) ? [{ kind: 'reference', ref: merge ? 'merge' : 'issue', number: Number(query), name: `${mention.sigil}${query}` }] : [];
    mention.items = [...listed.map(item => ({ kind: 'reference', ref: item.kind, number: item.number, name: `${word(item)}${item.number}`, where: item.title, description: item.state })), ...typed];
    mention.active = Math.min(mention.active, Math.max(0, mention.items.length - 1));
    const rows = mention.items.map((entry, index) => entryRow(entry, index));
    // A leading "!" also starts a shell command in Codex and Claude chats, so show available matches and stay quiet if none match.
    if (merge && !query && mention.start === 0 && (selection().agent === 'codex' || selection().agent === 'claude')) return rows;
    if (!mention.references) rows.push(noteRow('Loading…'));
    else if (!rows.length) rows.push(noteRow(mention.note || (merge ? 'No open merge requests' : 'No open issues or pull requests')));
    return rows;
  }
  function skillRows() {
    mention.items = skillsMatching().slice(0, 50);
    mention.active = Math.min(mention.active, Math.max(0, mention.items.length - 1));
    if (!mention.commands) return [noteRow('Loading…')];
    if (!mention.items.length) return [noteRow('No skills')];
    return mention.items.map((entry, index) => entryRow(entry, index));
  }
  // Slash commands: "/{name}", argument hint, and right-aligned description (full text on hover), with prefix matches
  // ahead of substring matches (including aliases). Rows marked disabled by the engine (for example on a harness-switch
  // turn) render disabled with the engine's note. Poly's own app commands appear first while the agent's list loads, and
  // Codex's enabled skills appear below under a "Skills" heading (inserting "/{name} ", sent to Codex as skill input
  // alongside `$` mentions).
  function commandRows() {
    const query = mention.query;
    const app = appCommands();
    const taken = new Set(app.map(command => command.name));
    const own = (mention.commands || []).filter(command => !command.skill && ![command.name, ...command.aliases].some(name => taken.has(name.toLowerCase())));
    const names = command => [command.name, ...command.aliases].map(name => name.toLowerCase());
    const matching = list => {
      const begins = list.filter(command => names(command).some(name => name.startsWith(query)));
      return [...begins, ...list.filter(command => !begins.includes(command) && names(command).some(name => name.includes(query)))];
    };
    const found = matching([...app, ...own]);
    const skills = matching((mention.commands || []).filter(command => command.skill));
    const said = mention.commands ? mention.note : null;
    mention.items = [...found, ...skills].filter(command => !command.disabled);
    mention.active = Math.min(mention.active, Math.max(0, mention.items.length - 1));
    const row = command => {
      const index = mention.items.indexOf(command);
      const parts = [make('span', 'mention-name', `/${command.name}`)];
      if (command.hint) parts.push(make('span', 'mention-hint', command.hint));
      if (command.description) parts.push(make('span', 'mention-description', command.description));
      const node = optionRow(command, index, parts, index < 0);
      if (command.description) node.title = command.description;
      return node;
    };
    const rows = said ? [noteRow(said)] : [];
    rows.push(...found.map(row));
    if (skills.length) rows.push(headingRow('Skills'), ...skills.map(row));
    if (!mention.commands) rows.push(noteRow('Loading…'));
    else if (!found.length && !skills.length && (mention.commands.length || !said)) rows.push(noteRow('No commands'));
    return rows;
  }
  return { updateMention, readCommands, commandRows, skillRows, atRows, referenceRows };
}
