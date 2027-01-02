// Computer & Browser Use settings rows, per-machine scope chips, TCC permissions, and preset controls.
import { poly, shell } from '../core.js';
import { button } from '../settings.js';
import { agentMark } from '../projects.js';
import { connectionMark } from '../final-sidebar/shared.js';
import { terminalDialog, terminalHere } from '../final-settings/provider-catalogue.js';

const { el, icon } = poly.ui;

// Named before the engine's own list is read (`cua.ts`, which gives everything but the search words), so ⌘K finds them.
const CUA_DEFAULTS = [
  { id: 'poly-cua', name: 'Poly Native macOS CUA', platforms: ['darwin'], keywords: 'cua computer use macos desktop poly-cua native swift background accessibility screen recording' },
  { id: 'noca', name: 'NOCA (VM & Multi-OS CUA)', keywords: 'cua computer use noca nvidia vm linux windows macos desktop browser terminal sandbox cli skill' },
  { id: 'noca-controllers', name: 'NOCA Controllers MCP', keywords: 'cua computer use noca controllers mcp linux windows macos remote desktop browser terminal https' },
  { id: 'lightpanda', name: 'Lightpanda MCP', keywords: 'cua browser lightpanda zig headless mcp computer use' },
  { id: 'agent-browser', name: 'agent-browser', keywords: 'cua browser agent-browser vercel chromium cli computer use' },
  { id: 'chrome-devtools', name: 'Chrome DevTools (Live Chrome)', keywords: 'cua browser chrome devtools mcp autoconnect live computer use' },
  { id: 'playwright-cli', name: 'Playwright CLI', keywords: 'cua browser playwright cli webkit firefox computer use' },
  { id: 'playwright-mcp', name: 'Playwright MCP (Headless)', keywords: 'cua browser playwright mcp headless isolated chrome computer use' },
  { id: 'peekaboo', name: 'Peekaboo MCP', platforms: ['darwin'], keywords: 'cua computer use macos desktop peekaboo mcp' },
];

export function createCuaSettings({
  getHost,
  connectedHosts,
  hostNameOf,
  onHost,
  hostAddress,
  hostAgentsList,
  agentName,
  selectedSettings,
  saveEngine,
  chooseScope,
  HARNESS_TABS,
  draw,
  rowOf,
  toggle,
  tell,
  close,
}) {
  let cuaState = null;
  let cuaLiveStatus = null;
  let cuaError = null;
  let cuaLoading = false;
  let cuaTicket = 0;
  const installingCua = new Set();
  const pendingCuaRechecks = new Set();

  function reset() {
    cuaState = null;
    cuaError = null;
    cuaLoading = false;
    cuaTicket += 1;
    pendingCuaRechecks.clear();
  }

  function applyState(next) {
    cuaTicket += 1;
    cuaLoading = false;
    cuaError = null;
    cuaState = next;
  }

  const cuaAddress = ({ fresh = false, host = getHost() } = {}) => {
    const project = poly.state.project;
    const projectId = project && (project.connection || '') === host ? project.id : '';
    const base = `/api/integrations?${new URLSearchParams({
      kind: 'cua',
      ...(projectId ? { projectId } : {}),
      ...(fresh ? { fresh: '1' } : {}),
    })}`;
    return hostAddress(base, host);
  };

  // What each CLI's settings still run through Node (`cua.ts` `legacyByAgent`), as computer use's list last read it.
  const legacyOf = agentId => {
    if (getHost()) return [];
    const own = cuaState?.presets?.find(preset => preset.id === 'poly-cua')?.legacyByAgent?.[agentId];
    return Array.isArray(own) ? own : [];
  };

  function read({ fresh = false, recheck = null, host = getHost() } = {}) {
    const targetHost = host;
    if (targetHost !== getHost()) return;
    if (recheck) pendingCuaRechecks.add(recheck);
    const chatsLegacy = () => (targetHost ? '' : JSON.stringify(['claude', 'codex', 'antigravity'].map(legacyOf)));
    const before = chatsLegacy();
    const ticket = ++cuaTicket;
    cuaLoading = true;
    cuaError = null;
    draw('general');
    Promise.allSettled([
      poly.get(cuaAddress({ fresh, host: targetHost })),
      targetHost ? Promise.resolve(null) : poly.get('/api/cua/status'),
    ]).then(([integrationsRes, statusRes]) => {
      if (ticket !== cuaTicket || targetHost !== getHost()) return;
      if (integrationsRes.status === 'fulfilled') {
        cuaState = integrationsRes.value || null;
        cuaError = null;
        for (const preset of cuaState?.presets || []) {
          if (preset.ready === true || (pendingCuaRechecks.has(preset.id) && preset.ready === false)) {
            installingCua.delete(`${targetHost}:${preset.id}`);
          }
        }
        pendingCuaRechecks.clear();
      } else {
        cuaError = integrationsRes.reason?.message || String(integrationsRes.reason);
      }
      if (!targetHost && statusRes.status === 'fulfilled' && statusRes.value) {
        cuaLiveStatus = statusRes.value;
      }
    }).finally(() => {
      if (ticket === cuaTicket && targetHost === getHost()) {
        cuaLoading = false;
        draw('general');
        if (!targetHost && chatsLegacy() !== before) draw('agents');
      }
    });
  }

  function readIfIdle() {
    if (!cuaState && !cuaLoading) read();
  }

  function onStatus(status) {
    cuaLiveStatus = status;
  }

  // Computer use's helper, PolyCUA, holds both, so they are known only while it runs, as computer use is on.
  function cuaPermissions() {
    const off = cuaLiveStatus?.available === false;
    const live = cuaLiveStatus?.permissions;
    const cached = cuaState?.permissions;
    const pick = key => (off ? null : typeof live?.[key] === 'boolean' ? live[key] : typeof cached?.[key] === 'boolean' ? cached[key] : null);
    return {
      accessibility: pick('accessibility'),
      screenRecording: pick('screenRecording'),
    };
  }

  async function openMacPermission(kind) {
    rowOf('cua-permissions')?.showError('');
    try {
      await poly.post('/api/cua/control', { action: 'open-permissions', kind });
    } catch (error) {
      rowOf('cua-permissions')?.showError(error.message || String(error));
    }
  }

  // The legacy Node bridge's banner and its switch to PolyCUA's binary (`cua.ts` `upgrade-poly-cua`): for every CLI on
  // computer use's row (`who` names them), or for one CLI (`agent`) on its Message other chats row (Settings › Agents),
  // where the switch moves that CLI's servers alone.
  function legacyBanner(rowId, servers, who = '', agent = null) {
    const what = servers.length > 1 ? 'Computer use and Message other chats run'
      : servers[0] === 'poly-chats' ? 'Message other chats runs' : 'Computer use runs';
    const host = getHost();
    const upgradeBtn = button('Switch to native', async () => {
      rowOf(rowId)?.showError('');
      upgradeBtn.disabled = true;
      try {
        const answer = await poly.post(cuaAddress({ host }), { kind: 'cua', action: 'upgrade-poly-cua', ...(agent ? { agent } : {}) });
        if (host !== getHost()) return;
        if (answer?.prerequisites) { applyState(answer); draw('general'); draw('agents'); }
        else read({ fresh: true, host });
      } catch (error) {
        if (host !== getHost()) return;
        const msg = error?.message || String(error);
        try {
          const next = await poly.get(cuaAddress({ fresh: true, host }));
          if (host !== getHost()) return;
          if (next?.prerequisites) applyState(next);
        } catch { /* keep current state */ }
        if (host !== getHost()) return;
        draw('general');
        draw('agents');
        rowOf(rowId)?.showError(msg);
      }
    });
    return el('div', { class: 'cua-legacy-banner' },
      el('span', { class: 'cua-legacy-text' },
        who ? `${what} on the legacy Node bridge for ${who} (~60 MB/agent)` : `${what} on the legacy Node bridge (~60 MB)`),
      upgradeBtn);
  }

  function cuaPresetList({ isRemote, hostPlatform }) {
    return (cuaState?.presets.map(item => ({ ...CUA_DEFAULTS.find(({ id }) => id === item.id), ...item })) || CUA_DEFAULTS).filter(preset => {
      if (isRemote && preset.id === 'poly-cua') return false;
      if (!preset.platforms) return true;
      return hostPlatform ? preset.platforms.includes(hostPlatform) : !isRemote;
    });
  }

  function rows() {
    const host = getHost();
    const isRemote = Boolean(host);
    const hostPlatform = cuaState?.platform || (isRemote ? null : 'darwin');
    const isMac = hostPlatform === 'darwin';
    const settings = selectedSettings();
    const prereqs = cuaState?.prerequisites || null;
    const installedHarnesses = HARNESS_TABS.filter(([id]) => hostAgentsList(host).some(agent => agent.id === id && agent.installed));
    const acpCuaHarnesses = hostAgentsList(host)
      .filter(agent => agent.installed && !['claude', 'codex', 'antigravity'].includes(agent.id) && agent.clientMcp !== false)
      .map(agent => [agent.id, agent.name, agent.name]);
    const harnessesFor = preset => (preset.id === 'poly-cua' || preset.id === 'noca-controllers')
      ? [...installedHarnesses, ...acpCuaHarnesses]
      : installedHarnesses;
    const here = terminalHere(host);
    const remotes = connectedHosts();

    // Computer & Browser Use targets one machine at a time; when remotes are connected, show one-click machine chips
    // so users never silently edit This Mac while the page header reads "All machines".
    const scopeRow = remotes.length ? {
      id: 'cua-machine',
      title: 'Machine',
      tip: 'Computer & Browser Use is configured per machine',
      keywords: 'cua computer use machine host remote ssh scope noca',
      controls: () => {
        const choice = id => el('button', {
          type: 'button',
          class: 'btn btn-small settings-machine-chip',
          'aria-label': hostNameOf(id),
          'aria-pressed': String(host === id),
          onclick: () => chooseScope(id || 'local'),
        }, id ? connectionMark(id) : icon('monitor'), hostNameOf(id));
        return el('div', { class: 'settings-machine-chips', role: 'group', 'aria-label': 'Computer & Browser Use machine' },
          choice(''), ...remotes.map(item => choice(item.id)));
      },
    } : null;

    const perms = cuaPermissions();
    const permCard = (kind, label, granted, listed) => typeof granted !== 'boolean' ? null : el('div', { class: 'cua-perm-card' },
      el('div', { class: 'cua-perm-info' },
        el('span', { class: `cua-perm-name ${granted ? 'ok' : 'warn'}` }, el('i'), label),
        el('span', { class: `cua-perm-status ${granted ? 'ok' : 'warn'}` }, granted ? 'Granted' : `Turn on ${listed}`)),
      granted || !poly.offers('open') ? null : button('Open Settings', () => openMacPermission(kind)));

    const permissionsRow = !isRemote && isMac ? {
      id: 'cua-permissions', title: 'Permissions & live viewer',
      tip: 'Read while computer use is on',
      keywords: 'cua permissions tcc accessibility screen recording macos live viewer computer use',
      controls: () => [
        button('Open Live Viewer', () => { close(); poly.commands.run('cua.viewer'); }),
        el('button', { type: 'button', class: 'icon-btn', title: 'Check permissions', 'aria-label': 'Check macOS permissions again',
          'aria-busy': String(cuaLoading), disabled: cuaLoading, onclick: () => read({ fresh: true, host }) }, icon('refresh')),
      ],
      body: perms.accessibility === null && perms.screenRecording === null ? null : () => el('div', { class: 'cua-perm-cards' },
        permCard('accessibility', 'Accessibility', perms.accessibility, 'PolyCUA'),
        permCard('screenRecording', 'Screen Recording', perms.screenRecording, 'Poly')),
    } : null;

    const prereqRow = {
      id: 'cua-prerequisites', title: 'Prerequisites',
      hint: cuaError || (!prereqs && cuaLoading ? 'Checking installed tools…' : ''),
      keywords: 'cua browser chrome autoconnect noca lightpanda agent-browser playwright npx prerequisites computer use',
      controls: () => [
        cuaError ? button('Retry', () => read({ fresh: true, host })) : null,
        el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Check prerequisites again',
          'aria-busy': String(cuaLoading), disabled: cuaLoading, onclick: () => read({ fresh: true, host }) }, icon('refresh')),
      ],
      body: () => {
        if (!prereqs) return null;
        const chrome = prereqs.chrome || { installed: false, version: null, autoConnect: false };
        const chromeTone = chrome.installed ? (chrome.autoConnect ? 'ok' : 'warn') : '';
        const chromeLabel = chrome.installed ? `Chrome${chrome.version ? ` ${chrome.version}` : ''}` : 'Chrome not found';
        return el('div', { class: 'cua-prereqs' },
          el('span', { class: `cua-prereq${chromeTone ? ` ${chromeTone}` : ''}` }, el('i'), chromeLabel,
            chrome.installed ? el('span', { class: `badge ${chrome.autoConnect ? 'cua-badge-ok' : 'cua-badge-warn'}` },
              chrome.autoConnect ? '--autoConnect ready' : 'Chrome 144+ needed') : null),
          el('span', { class: `cua-prereq${prereqs.noca ? ' ok' : ''}` }, el('i'),
            prereqs.noca ? 'NOCA' : 'NOCA · Not installed'),
          el('span', { class: `cua-prereq${prereqs.nocaControllers ? ' ok' : ''}` }, el('i'),
            prereqs.nocaControllers ? 'NOCA Controllers' : 'NOCA Controllers · Not set up'),
          el('span', { class: `cua-prereq${prereqs.lightpanda ? ' ok' : ''}` }, el('i'),
            prereqs.lightpanda ? 'Lightpanda' : 'Lightpanda · Not installed'),
          el('span', { class: `cua-prereq${prereqs.agentBrowser ? ' ok' : ''}` }, el('i'),
            prereqs.agentBrowser ? 'agent-browser' : 'agent-browser · Not installed'),
          el('span', { class: `cua-prereq${prereqs.playwrightCli ? ' ok' : ''}` }, el('i'),
            prereqs.playwrightCli ? 'playwright-cli' : 'playwright-cli · Not installed'),
          el('span', { class: `cua-prereq${prereqs.npx ? ' ok' : ' warn'}` }, el('i'),
            prereqs.npx ? 'npx' : 'npx · Missing'));
      },
    };

    const claudeChromeRow = !isRemote && settings ? {
      // Claude Code's "Enabled by default" setting (`claudeInChromeDefaultEnabled`, written the same way `/chrome` does).
      id: 'cua-claude-chrome', title: 'Claude in Chrome', tip: 'Claude Code’s own setting, as /chrome sets it',
      keywords: 'cua browser chrome claude native computer use --chrome',
      controls: () => toggle(settings.claudeChrome === true, 'Claude in Chrome',
        checked => saveEngine(rowOf('cua-claude-chrome'), { claudeChrome: checked })),
    } : null;

    const codexPolicyRows = cuaState?.codexPolicy?.available ? [
      ['browser_use', 'browserUse', 'Codex Browser Use', 'cua browser codex policy computer use'],
      ['computer_use', 'computerUse', 'Codex Computer Use', 'cua computer use desktop codex policy'],
    ].map(([key, prop, label, keywords]) => ({
      id: `cua-codex-${key}`, title: label, keywords,
      controls: () => toggle(cuaState.codexPolicy[prop] === true, label, async (checked, node) => {
        const rowId = `cua-codex-${key}`;
        rowOf(rowId)?.showError('');
        node.disabled = true;
        try {
          const answer = await poly.post(cuaAddress({ host }), { kind: 'cua', action: 'codex-policy', key, enabled: checked });
          if (host !== getHost()) return;
          if (answer?.prerequisites) { applyState(answer); draw('general'); }
          else read({ fresh: true, host });
        } catch (error) {
          node.checked = !checked;
          if (host === getHost()) rowOf(rowId)?.showError(error.message);
        } finally { node.disabled = false; }
      }),
    })) : [];

    const installControl = preset => {
      const key = `${host}:${preset.id}`;
      if (installingCua.has(key)) return button('Check again', () => read({ fresh: true, recheck: preset.id, host }), { disabled: cuaLoading });
      const cmd = preset.installCommand;
      if (!cmd) return el('span', { class: 'setting-hint' }, 'Not installed');
      return button('Install', async () => {
        const ok = await shell.dialog({
          title: `Install ${preset.name}${onHost(host)}?`, submit: 'Install', className: 'settings-dialog',
          body: [el('pre', { class: 'settings-command' }, el('code', null, cmd)),
            el('p', { class: 'setting-hint' }, `Runs in a terminal window${onHost(host)}, where you can follow it.`)],
        });
        if (!ok) return;
        installingCua.add(key);
        draw('general');
        try {
          await terminalDialog({ title: `Install ${preset.name}${onHost(host)}`, command: cmd, host, under: 'Done checks for the installed CLI.' });
          if (host !== getHost()) { installingCua.delete(key); return; }
          read({ fresh: true, recheck: preset.id, host });
        } catch (error) { installingCua.delete(key); tell(error.message); draw('general'); }
      }, { disabled: !here, title: here ? `Runs ${cmd}` : 'Host is not connected' });
    };

    const agentPills = (preset, rowId, { disableOff = false } = {}) =>
      el('div', { class: 'cua-pills', role: 'group', 'aria-label': `${preset.name} agents` },
        ...harnessesFor(preset).map(([agentId, label, full]) => {
          const unavailable = preset.agents[agentId] === null;
          const enabled = preset.agents[agentId] === true;
          const blocked = disableOff && !enabled;
          const check = enabled ? icon('check') : null;
          if (check) check.classList.add('cua-pill-check');
          const unavailableTip = preset.id === 'noca' && agentId === 'antigravity'
            ? 'NOCA’s native skill installer supports Claude Code and Codex'
            : `${full} configuration unavailable`;
          const pill = el('button', {
            type: 'button', class: 'btn cua-pill', 'aria-pressed': String(enabled),
            title: unavailable ? unavailableTip
              : blocked ? `Install ${preset.name} first`
              : `${enabled ? 'Disable' : 'Enable'} ${preset.name} for ${full}`,
            disabled: unavailable || blocked,
            onclick: async () => {
              rowOf(rowId)?.showError('');
              pill.disabled = true;
              try {
                const answer = await poly.post(cuaAddress({ host }), {
                  kind: 'cua', action: 'toggle-preset', preset: preset.id, agent: agentId, enabled: !enabled,
                });
                if (host !== getHost()) return;
                if (answer?.prerequisites) { applyState(answer); draw('general'); }
                else read({ fresh: true, host });
              } catch (error) {
                pill.disabled = false;
                if (host === getHost()) rowOf(rowId)?.showError(error.message);
              }
            },
          }, agentMark(agentId, full), label, check);
          return pill;
        }));

    const presetRows = cuaPresetList({ isRemote, hostPlatform }).map(preset => {
      const rowId = `cua-preset:${preset.id}`;
      const hasAgentPills = preset.kind === 'mcp' || preset.skillAgents;
      const legacyAgents = isRemote ? [] : preset.legacyAgents || [];
      return {
        id: rowId, title: preset.name, tip: preset.description || '',
        // Why computer use's helper could not start, while it could not (`cua-stream.ts` `withStartFailure`).
        hint: preset.helperError || '',
        keywords: preset.keywords,
        controls: () => {
          if (!cuaState) return el('span', { class: 'setting-hint' }, cuaError ? 'Unavailable' : 'Checking…');
          if (hasAgentPills) {
            const targets = harnessesFor(preset);
            if (preset.skillAgents && !preset.ready) return installControl(preset);
            if (!preset.ready && preset.installCommand) {
              const anyEnabled = targets.some(([id]) => preset.agents[id] === true);
              const install = installControl(preset);
              return anyEnabled ? [install, agentPills(preset, rowId, { disableOff: true })] : install;
            }
            if (!targets.length) return el('span', { class: 'setting-hint' }, 'No compatible agent installed');
            return agentPills(preset, rowId);
          }
          if (preset.installed) return el('span', { class: 'badge cua-badge-ok' }, icon('check'), 'Installed');
          return installControl(preset);
        },
        ...(legacyAgents.length ? {
          // Which of Poly's own servers still start Node (`cua.ts` `legacyServers`): one switch moves them all.
          body: () => legacyBanner(rowId, preset.legacyServers, legacyAgents.map(agentName).join(', ')),
        } : {}),
      };
    });

    return [scopeRow, permissionsRow, prereqRow, claudeChromeRow, ...codexPolicyRows, ...presetRows].filter(Boolean);
  }

  return { reset, read, readIfIdle, legacyOf, legacyBanner, onStatus, rows };
}
