// Sidebar strip for chats stopped unasked by a crash, forced kill, or while waiting on the user.
import { poly } from '../core.js';

const { el, icon } = poly.ui;
const enc = encodeURIComponent;
const retryIds = new Map();

function requestIdFor(chat) {
  const key = `${chat.id}:${chat.updatedAt || ''}`;
  let id = retryIds.get(key);
  if (!id) {
    id = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `rr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    retryIds.set(key, id);
    if (retryIds.size > 128) retryIds.delete(retryIds.keys().next().value);
  }
  return { key, id };
}

/** Matches composer.js:3073-3078: sends edited Continue text when customized (unless CLI skill already holds it). */
function continueTextFor(agent) {
  const prompt = poly.prompts?.get?.('continue');
  if (!prompt || prompt.enabled === false) return null;
  const isAcp = agent && agent !== 'claude' && agent !== 'codex';
  const theirs = prompt.edited && !(prompt.on && !isAcp);
  const words = theirs ? poly.prompts.message('continue', agent, '') : '';
  return typeof words === 'string' && words.trim() ? words : undefined;
}

/** Collects non-archived idle chats marked `restartCut` across all projects and their side chats. */
export function collectRestartCut(projects) {
  if (poly.prompts?.enabled?.('continue') === false) return [];
  const seen = new Set();
  const items = [];
  const take = (chat, project) => {
    if (!chat || !chat.restartCut || chat.archived || chat.status === 'running') return;
    if (chat.sideParent && String(chat.sideParent).startsWith('session:')) return;
    if (seen.has(chat.id)) return;
    seen.add(chat.id);
    items.push({ chat, project, connection: project.connection || null });
  };
  for (const project of projects || []) {
    for (const chat of project.chats || []) take(chat, project);
    for (const side of project.sides || []) take(side, project);
  }
  items.sort((a, b) => String(b.chat.updatedAt || '').localeCompare(String(a.chat.updatedAt || '')));
  return items;
}

export function restartCutKey(items) {
  return items.map(({ chat, project, connection }) =>
    `${chat.id}\t${chat.title || ''}\t${chat.agent || ''}\t${project.name || ''}\t${connection || ''}`).join('\n');
}

async function dismissCut(items) {
  const byHost = new Map();
  for (const { chat, connection } of items) {
    const key = connection || '';
    if (!byHost.has(key)) byHost.set(key, []);
    byHost.get(key).push(chat.id);
  }
  const results = await Promise.allSettled([...byHost.entries()].map(([host, chatIds]) =>
    poly.post(`/api/restart/dismiss${host ? `?connection=${enc(host)}` : ''}`, { chatIds })));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) poly.ui.toast(failed.reason?.message || 'Could not dismiss restart notice.', { error: true });
}

async function resumeChats(selected, onOpen) {
  if (poly.prompts?.enabled?.('continue') === false) return { resumed: 0, failed: 0 };
  const results = await Promise.allSettled(selected.map(async ({ chat }) => {
    const text = continueTextFor(chat.agent);
    if (text === null) return null;
    const { key, id: requestId } = requestIdFor(chat);
    const body = { continue: true, ...(text ? { text } : {}), requestId };
    const answer = await poly.post(`/api/chats/${enc(chat.id)}/send`, body);
    retryIds.delete(key);
    return answer;
  }));
  const ok = [];
  const errors = [];
  results.forEach((result, idx) => {
    if (result.status === 'fulfilled') ok.push(selected[idx]);
    else errors.push(`${selected[idx].chat.title || 'New chat'}: ${result.reason?.message || String(result.reason)}`);
  });
  if (selected.length === 1 && ok.length === 1 && onOpen) onOpen(ok[0].chat);
  if (errors.length) {
    poly.ui.toast(errors.length === 1 ? errors[0] : `Could not resume ${errors.length} chats: ${errors[0]}`, { error: true });
  }
  return { resumed: ok.length, failed: errors.length };
}

export function restartResumeBanner(items, { machineName, onOpen }) {
  const single = items.length === 1;
  const label = single ? '1 chat stopped' : `${items.length} chats stopped`;
  const tip = items.map(({ chat, connection }) =>
    `${chat.title || 'New chat'}${connection ? ` (${machineName(connection)})` : ''}`).join('\n');
  let busy = false;
  const act = el('button', {
    type: 'button',
    class: 'btn restart-banner-action',
    onclick: async () => {
      if (busy) return;
      busy = true;
      act.disabled = true;
      try { await resumeChats(items, onOpen); }
      finally { busy = false; act.disabled = false; }
    },
  }, single ? 'Resume' : 'Resume all');
  const closeBtn = el('button', {
    type: 'button',
    class: 'icon-btn restart-banner-dismiss',
    title: 'Dismiss',
    'aria-label': 'Dismiss restart notice',
    onclick: async () => {
      if (busy) return;
      busy = true;
      closeBtn.disabled = true;
      try { await dismissCut(items); }
      finally { busy = false; closeBtn.disabled = false; }
    },
  }, icon('close'));
  return el('div', { class: 'restart-banner', role: 'region', 'aria-label': label, title: tip },
    el('span', { class: 'restart-banner-text' }, label),
    act,
    closeBtn);
}
