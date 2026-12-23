// Host CRUD, Quick Preview, Copy/Paste, Upload/Download, and context-menu operations bridging `pane.js` to `folder-tab.js`.
import { shell } from '../core.js';
import { within } from '../files.js';
import { joinAbs, trimPath } from './folder-helpers.js';

export function createFolderOps({
  poly, kit, inTree, outside, listKey, parentDir, tabId, openUnder, trashPlace, copyItems,
  getTree, isVisible, showingFound, render, getFolderTabs, getOpen,
  save, follow, getCopied, copyEntry, connectionFor, remoteNameFor, canOpenTerminalAt, openTerminalAt,
  openFile, openFolder, scopeFor, placeIn, sentTo, viewerFor, menuReady, viewActions, openWithItem, openWith,
}) {
  function placeForAbs(absPath, scope) {
    const clean = trimPath(absPath);
    return { ...(inTree(clean, scope) || { folder: null, path: clean }), scope };
  }

  function refreshDir(dirAbs, scope, excludeEntry = null, clearAllTree = false) {
    const clean = trimPath(dirAbs);
    const place = placeForAbs(clean, scope);
    const tree = getTree();
    if (clearAllTree) {
      tree.lists = new Map();
    } else if (!outside(place) && (!scope.foreign || scope.key === kit.scope()?.key)) {
      tree.lists.delete(listKey(place.folder, place.path));
    }
    if (isVisible() && !showingFound()) render();
    for (const item of getFolderTabs()) {
      if (item === excludeEntry || item.leaving || item.scope.key !== scope.key) continue;
      if ((item.ctrl?.path() || item.path) === clean) item.ctrl?.refresh();
    }
  }

  function attachToChat(tabEntry, absPaths) {
    if (!poly.composer?.insert) {
      poly.ui.toast('Open a chat to attach files');
      return;
    }
    const ownRoot = trimPath(tabEntry.scope.folder);
    const formatted = absPaths.map(absPath => {
      const rel = !tabEntry.foreign && ownRoot ? within(ownRoot, absPath) : null;
      const shown = rel || absPath;
      return /\s/.test(shown) ? `"${shown.replace(/"/g, '\\"')}"` : shown;
    });
    poly.composer.insert(formatted.join(' '));
    poly.ui.toast(`Attached ${absPaths.length} ${absPaths.length === 1 ? 'item' : 'items'} to chat`);
  }

  async function createEntry(tabEntry, kind, targetDir, name) {
    const nextAbs = joinAbs(targetDir, name);
    const place = placeForAbs(nextAbs, tabEntry.scope);
    const endpoint = kind === 'folder' ? '/api/files/mkdir' : '/api/files/create';
    await poly.post(kit.api(endpoint, { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
    refreshDir(targetDir, tabEntry.scope, tabEntry);
    return { absPath: nextAbs };
  }

  async function renameEntry(tabEntry, absPath, newName) {
    const dirAbs = parentDir(absPath);
    const nextAbs = joinAbs(dirAbs, newName);
    const fromPlace = placeForAbs(absPath, tabEntry.scope);
    const toPlace = placeForAbs(nextAbs, tabEntry.scope);
    const moving = openUnder(fromPlace);
    for (const doc of moving) if (doc.timer || doc.dirty) await save(doc);
    await poly.post(kit.api('/api/files/rename', { folder: fromPlace.folder || undefined }, tabEntry.scope), { path: fromPlace.path, to: toPlace.path });
    follow(moving, fromPlace.path, toPlace.path);
    for (const other of getFolderTabs()) {
      if (other === tabEntry || other.leaving || other.scope.key !== tabEntry.scope.key) continue;
      const otherPath = other.ctrl?.path() || other.path;
      if (otherPath === absPath || otherPath.startsWith(`${absPath}/`)) {
        other.ctrl?.navigate(nextAbs + otherPath.slice(absPath.length));
      }
    }
    refreshDir(dirAbs, tabEntry.scope, tabEntry, true);
    return { absPath: nextAbs };
  }

  // How many went to the Trash, one after another until one fails or is refused.
  async function trashEntries(tabEntry, entryList) {
    const how = { left: entryList.length, permanent: false };
    const dirs = new Set();
    try {
      for (const item of entryList) {
        if (!await trashPlace(placeForAbs(item.absPath, tabEntry.scope), item.name, how)) break;
        how.left -= 1;
        dirs.add(parentDir(item.absPath));
      }
    } catch (error) { shell.fail(error); }
    for (const dir of dirs) refreshDir(dir, tabEntry.scope, tabEntry);
    return entryList.length - how.left;
  }

  async function duplicateEntry(tabEntry, absPath) {
    const place = placeForAbs(absPath, tabEntry.scope);
    await poly.post(kit.api('/api/files/copy', { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
    refreshDir(parentDir(absPath), tabEntry.scope, tabEntry);
  }

  function copyItem(tabEntry, item) {
    const place = placeForAbs(item.absPath, tabEntry.scope);
    copyEntry(place, { name: item.name, kind: item.kind, path: place.path });
  }

  function canPasteInto(tabEntry) {
    const copied = getCopied();
    if (!copied || poly.state.remoteSession?.remote === true) return false;
    return !copied.connection || copied.connection === connectionFor(tabEntry.scope);
  }

  async function uploadFiles(tabEntry, targetDir, localPaths, isRemote) {
    const dirPlace = placeForAbs(targetDir, tabEntry.scope);
    const endpoint = isRemote ? '/api/files/upload' : '/api/files/import';
    const answer = await poly.post(kit.api(endpoint, { folder: dirPlace.folder || undefined }, tabEntry.scope), { paths: localPaths, to: dirPlace.path });
    refreshDir(targetDir, tabEntry.scope, tabEntry);
    const n = answer.paths.length;
    poly.ui.toast(`${isRemote ? 'Uploaded' : 'Added'} ${n} ${n === 1 ? 'item' : 'items'}`);
  }

  async function pasteInto(tabEntry, targetDir) {
    if (!canPasteInto(tabEntry)) return;
    const copied = getCopied();
    if (!copied.connection && connectionFor(tabEntry.scope)) {
      await uploadFiles(tabEntry, targetDir, [copied.absPath], true);
      return;
    }
    const dirPlace = placeForAbs(targetDir, tabEntry.scope);
    await poly.post(kit.api('/api/files/import', { folder: dirPlace.folder || undefined }, tabEntry.scope), { paths: [copied.absPath], to: dirPlace.path });
    refreshDir(targetDir, tabEntry.scope, tabEntry);
  }

  async function downloadEntries(tabEntry, absPaths) {
    let ok = 0;
    let lastPath = '';
    for (const absPath of absPaths) {
      const place = placeForAbs(absPath, tabEntry.scope);
      try {
        const answer = await poly.post(kit.api('/api/files/download', { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
        ok += 1;
        lastPath = answer.path;
      } catch (error) {
        shell.fail(error);
      }
    }
    if (ok === 1) poly.ui.toast(`Downloaded to ${lastPath}`);
    else if (ok > 1) poly.ui.toast(`Downloaded ${ok} items to Downloads`);
  }

  function previewFile(tabEntry, filePath, isRemote, foreignArgs) {
    const allTabs = poly.tabs.list();
    const myPane = allTabs.find(tab => tab.id === tabEntry.id)?.pane;
    const scope = scopeFor(null, foreignArgs.chatId, foreignArgs.connection);
    const place = scope && placeIn(scope, filePath);
    const existingTab = place && allTabs.find(tab => tab.id === tabId(place));
    const keepFocus = () => {
      if (!tabEntry.leaving && tabEntry.el?.isConnected && poly.tabs.isShown(tabEntry.id)) tabEntry.ctrl?.focus();
    };
    if (existingTab) {
      if (existingTab.pane === myPane) {
        poly.ui.toast('Already open in this pane');
        keepFocus();
        return { id: existingTab.id, created: false, samePane: true };
      }
      poly.tabs.front(existingTab.id);
      queueMicrotask(keepFocus);
      requestAnimationFrame(keepFocus);
      return { id: existingTab.id, created: false };
    }
    const otherFilePane = allTabs.find(tab => tab.shown && tab.pane !== myPane && tab.kind === 'file')?.pane;
    const otherPane = otherFilePane || allTabs.find(tab => tab.shown && tab.pane !== myPane)?.pane || null;
    const viewOverride = sentTo(filePath, isRemote) ? 'source' : undefined;
    const target = otherPane ? { pane: otherPane } : { beside: { tab: tabEntry.id, side: 'right' } };
    const openedId = openFile(filePath, { preview: true, ...target, view: viewOverride, ...foreignArgs });
    queueMicrotask(keepFocus);
    requestAnimationFrame(keepFocus);
    return { id: openedId || null, created: Boolean(openedId) };
  }

  function closePreview(tabEntry, tabId) {
    if (!tabId) return false;
    const tab = poly.tabs.list().find(item => item.id === tabId);
    if (!tab?.preview) return false;
    const doc = getOpen().find(item => item.id === tabId);
    if (doc && (doc.dirty || doc.timer || doc.saving)) return false;
    poly.tabs.close(tabId, { forget: true });
    queueMicrotask(() => {
      if (!tabEntry.leaving && tabEntry.el?.isConnected && poly.tabs.isShown(tabEntry.id)) tabEntry.ctrl?.focus();
    });
    return true;
  }

  async function entryMenu(tabEntry, item, helpers, foreignArgs) {
    const place = placeForAbs(item.absPath, tabEntry.scope);
    const isDir = item.kind === 'directory';
    const remoteName = remoteNameFor(tabEntry.scope);
    const remoteSession = poly.state.remoteSession?.remote === true;
    if (!isDir) await menuReady(place);
    const opening = [];
    if (isDir) {
      opening.push({ label: 'Open', run: () => helpers.openDir(item.absPath) });
      opening.push({ label: 'Open in new tab', run: () => openFolder(item.absPath, { mode: 'tab', fresh: true, ...foreignArgs }) });
      if (inTree(item.absPath, tabEntry.scope)) opening.push({ label: 'Reveal in Files', run: () => openFolder(item.absPath, { mode: 'tree', ...foreignArgs }) });
    } else {
      const views = viewActions(place);
      if (!views.length || viewerFor(place.path)?.startsWith('external:')) {
        opening.push({ label: 'Open', run: () => openFile(item.absPath, { preview: false, ...foreignArgs }) });
      } else {
        opening.push(...views);
      }
      opening.push({ label: 'Quick Preview', key: 'Space', run: () => helpers.preview(item) });
      opening.push(openWithItem(place));
    }
    opening.push({ label: 'Attach to chat', run: () => attachToChat(tabEntry, [item.absPath]) });
    if (remoteName && !remoteSession) opening.push({ label: 'Download', run: () => downloadEntries(tabEntry, [item.absPath]) });
    if (!remoteName && !remoteSession) opening.push({ label: 'Reveal in Finder', run: () => openWith('finder', place).catch(shell.fail) });
    if (isDir) {
      opening.push(canOpenTerminalAt(tabEntry.scope)
        ? { label: 'Open terminal here', run: () => openTerminalAt(item.absPath, tabEntry.scope) }
        : { label: 'Open terminal here', disabled: true, title: `On ${remoteName || 'another host'}` });
    }
    const targetDir = isDir ? item.absPath : parentDir(item.absPath);
    return [
      ...opening,
      '-',
      ...copyItems(place, !isDir),
      '-',
      { label: 'New file…', run: () => helpers.promptNew('file', targetDir) },
      { label: 'New folder…', run: () => helpers.promptNew('folder', targetDir) },
      '-',
      { label: 'Copy', key: '⌘C', run: () => copyItem(tabEntry, item) },
      ...(!remoteSession ? [{ label: 'Paste', key: '⌘V', disabled: !canPasteInto(tabEntry), run: () => helpers.paste(targetDir) }] : []),
      { label: 'Duplicate', run: () => helpers.duplicate(item) },
      '-',
      { label: 'Rename', key: 'F2', run: () => helpers.promptRename(item) },
      { label: 'Move to Trash', key: '⌘⌫', danger: true, run: () => helpers.trash([item]) },
    ];
  }

  return {
    attachToChat, createEntry, renameEntry, trashEntries, duplicateEntry,
    copyItem, canPasteInto, pasteInto, downloadEntries, uploadFiles,
    previewFile, closePreview, entryMenu,
  };
}
