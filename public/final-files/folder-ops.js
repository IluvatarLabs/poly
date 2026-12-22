// Host CRUD, Quick Preview, Copy/Paste, Upload/Download, and context-menu operations bridging `pane.js` to `folder-tab.js`.
export function createFolderOps({
  poly, kit, trim, within, otherFolders, cliRoots, outside, listKey, parentDir,
  getTree, isVisible, showingFound, render, getFolderTabs,
  getOpen, setOpen, drop, save, follow, saveTabs,
  getCopied, setCopied, copyEntry, pathOf, connectionFor, remoteNameFor, canOpenTerminalAt, openTerminalAt,
  openFile, openFolder, locateFolder, locate, chatPlace, refOf, viewerFor, HTML,
  menuReady, viewActions, openWithItem, openWith, copyPath, readFile, say,
}) {
  function joinAbsPath(dir, name) {
    const clean = dir === '/' ? '/' : trim(dir);
    if (!clean || clean === '/') return `/${name}`;
    return `${clean}/${name}`;
  }

  function placeForAbs(absPath, scope, foreign = false) {
    const clean = absPath === '/' || absPath === '~' ? absPath : trim(absPath);
    if (!foreign && clean.startsWith('/')) {
      const ownRoot = trim(scope?.folder || '');
      if (ownRoot && (clean === ownRoot || within(ownRoot, clean))) {
        return { folder: null, path: clean === ownRoot ? '' : within(ownRoot, clean), scope };
      }
      for (const other of otherFolders(poly, ownRoot)) {
        const rootPath = trim(other.path);
        if (rootPath && (clean === rootPath || within(rootPath, clean))) {
          return { folder: rootPath, path: clean === rootPath ? '' : within(rootPath, clean), scope };
        }
      }
      for (const cliRoot of cliRoots()) {
        const rootPath = trim(cliRoot);
        if (rootPath && (clean === rootPath || within(rootPath, clean))) {
          return { folder: cliRoot, path: clean === rootPath ? '' : within(rootPath, clean), scope };
        }
      }
    }
    return { folder: null, path: clean, scope };
  }

  function refreshDir(dirAbs, scope, excludeEntry = null, clearAllTree = false) {
    const clean = dirAbs === '/' || dirAbs === '~' ? dirAbs : trim(dirAbs);
    const place = placeForAbs(clean, scope, Boolean(scope?.foreign));
    const tree = getTree();
    if (clearAllTree) {
      tree.lists = new Map();
    } else if (!outside(place) && (!scope?.foreign || scope.key === kit.scope()?.key)) {
      tree.lists.delete(listKey(place.folder, place.path));
    }
    if (isVisible() && !showingFound()) render();
    for (const item of getFolderTabs()) {
      if (item === excludeEntry || item.leaving || item.scope.key !== scope.key) continue;
      if (trim(item.ctrl?.path() || item.path) === clean) item.ctrl?.refresh();
    }
  }

  function attachToChat(tabEntry, absPaths) {
    const list = (absPaths || []).filter(Boolean);
    if (!list.length) return;
    if (!poly.composer?.insert) {
      poly.ui.toast('Open a chat to attach files');
      return;
    }
    const ownRoot = trim(tabEntry.scope?.folder || '');
    const formatted = list.map(absPath => {
      const rel = !tabEntry.foreign && ownRoot ? within(ownRoot, absPath) : null;
      const shown = rel || absPath;
      return /\s/.test(shown) ? `"${shown.replace(/"/g, '\\"')}"` : shown;
    });
    poly.composer.insert(formatted.join(' '));
    poly.ui.toast(`Attached ${list.length} ${list.length === 1 ? 'item' : 'items'} to chat`);
  }

  async function createEntry(tabEntry, kind, targetDir, name) {
    const nextAbs = joinAbsPath(targetDir, name);
    const place = placeForAbs(nextAbs, tabEntry.scope, tabEntry.foreign);
    const endpoint = kind === 'folder' ? '/api/files/mkdir' : '/api/files/create';
    await poly.post(kit.api(endpoint, { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
    refreshDir(targetDir, tabEntry.scope, tabEntry);
    return { absPath: nextAbs };
  }

  async function renameEntry(tabEntry, absPath, newName) {
    const dirAbs = parentDir(absPath);
    const nextAbs = joinAbsPath(dirAbs, newName);
    const fromPlace = placeForAbs(absPath, tabEntry.scope, tabEntry.foreign);
    const toPlace = placeForAbs(nextAbs, tabEntry.scope, tabEntry.foreign);
    const moving = getOpen().filter(doc => !doc.untitled && doc.scope.key === tabEntry.scope.key && doc.folder === fromPlace.folder
      && (doc.path === fromPlace.path || doc.path.startsWith(`${fromPlace.path}/`)));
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

  async function trashEntries(tabEntry, entryList) {
    if (!Array.isArray(entryList) || !entryList.length) return 0;
    let count = 0;
    let permanentAll = false;
    const affectedDirs = new Set();
    for (const item of entryList) {
      const place = placeForAbs(item.absPath, tabEntry.scope, tabEntry.foreign);
      const where = kit.api('/api/files/trash', { folder: place.folder || undefined }, tabEntry.scope);
      try {
        let answer = await poly.post(where, { path: place.path, ...(permanentAll ? { permanent: true } : {}) });
        if (!answer?.trashed) {
          const remaining = entryList.length - count;
          const title = remaining > 1
            ? `Couldn’t move “${item.name}” to the Trash. Delete these ${remaining} items permanently?`
            : `Couldn’t move “${item.name}” to the Trash. Delete it permanently?`;
          const ok = await poly.ui.confirm({
            title,
            body: [answer?.reason, 'This cannot be undone.'].filter(Boolean).join(' '),
            confirm: 'Delete',
            danger: true,
          });
          if (!ok) break;
          if (remaining > 1) permanentAll = true;
          answer = await poly.post(where, { path: place.path, permanent: true });
        }
        const moving = getOpen().filter(doc => !doc.untitled && doc.scope.key === tabEntry.scope.key && doc.folder === place.folder
          && (doc.path === place.path || doc.path.startsWith(`${place.path}/`)));
        for (const doc of moving) {
          doc.leaving = true;
          poly.tabs.close(doc.id, { forget: true });
          setOpen(getOpen().filter(other => other !== doc));
          drop(doc);
        }
        if (moving.length) saveTabs();
        const copied = getCopied();
        if (copied && copied.folder === place.folder && (copied.path === place.path || copied.path.startsWith(`${place.path}/`))) setCopied(null);
        affectedDirs.add(parentDir(item.absPath));
        count += 1;
      } catch (error) {
        say(error);
        break;
      }
    }
    for (const dir of affectedDirs) refreshDir(dir, tabEntry.scope, tabEntry);
    return count;
  }

  async function duplicateEntry(tabEntry, absPath) {
    const place = placeForAbs(absPath, tabEntry.scope, tabEntry.foreign);
    await poly.post(kit.api('/api/files/copy', { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
    refreshDir(parentDir(absPath), tabEntry.scope, tabEntry);
  }

  function copyItem(tabEntry, item) {
    const place = placeForAbs(item.absPath, tabEntry.scope, tabEntry.foreign);
    copyEntry(place, { name: item.name, kind: item.kind, path: place.path });
  }

  function canPasteInto(tabEntry) {
    const copied = getCopied();
    if (!copied || poly.state.remoteSession?.remote === true) return false;
    const srcConn = copied.connection ?? null;
    const dstConn = connectionFor(tabEntry.scope) || null;
    return srcConn === dstConn || (!srcConn && Boolean(dstConn));
  }

  async function uploadFiles(tabEntry, targetDir, localPaths, isRemote) {
    const list = (localPaths || []).filter(Boolean);
    if (!list.length) return [];
    const dirPlace = placeForAbs(targetDir, tabEntry.scope, tabEntry.foreign);
    const endpoint = isRemote ? '/api/files/upload' : '/api/files/import';
    const answer = await poly.post(kit.api(endpoint, { folder: dirPlace.folder || undefined }, tabEntry.scope), { paths: list, to: dirPlace.path });
    const created = Array.isArray(answer?.paths) ? answer.paths : list;
    refreshDir(targetDir, tabEntry.scope, tabEntry);
    const n = created.length || list.length;
    poly.ui.toast(`${isRemote ? 'Uploaded' : 'Added'} ${n} ${n === 1 ? 'item' : 'items'}`);
    return created;
  }

  async function pasteInto(tabEntry, targetDir) {
    if (!canPasteInto(tabEntry)) return;
    const copied = getCopied();
    const srcConn = copied.connection ?? null;
    const dstConn = connectionFor(tabEntry.scope) || null;
    const srcPath = copied.absPath || pathOf(copied);
    if (!srcConn && dstConn) {
      await uploadFiles(tabEntry, targetDir, [srcPath], true);
      return;
    }
    const dirPlace = placeForAbs(targetDir, tabEntry.scope, tabEntry.foreign);
    await poly.post(kit.api('/api/files/import', { folder: dirPlace.folder || undefined }, tabEntry.scope), { paths: [srcPath], to: dirPlace.path });
    refreshDir(targetDir, tabEntry.scope, tabEntry);
  }

  async function downloadEntries(tabEntry, absPaths) {
    const list = (absPaths || []).filter(Boolean);
    if (!list.length) return;
    let ok = 0;
    let lastPath = '';
    for (const absPath of list) {
      const place = placeForAbs(absPath, tabEntry.scope, tabEntry.foreign);
      try {
        const answer = await poly.post(kit.api('/api/files/download', { folder: place.folder || undefined }, tabEntry.scope), { path: place.path });
        ok += 1;
        lastPath = answer?.path || '';
      } catch (error) {
        say(error);
      }
    }
    if (ok === 1 && lastPath) poly.ui.toast(`Downloaded to ${lastPath}`);
    else if (ok > 1) poly.ui.toast(`Downloaded ${ok} items to Downloads`);
  }

  function expectedFileTabId(filePath, foreignArgs) {
    if (typeof foreignArgs?.chatId === 'string' && foreignArgs.chatId && foreignArgs.chatId !== kit.scope()?.param?.[1]) {
      const found = chatPlace(filePath, foreignArgs.folder || null, foreignArgs.chatId, foreignArgs.connection || null);
      if (!found) return null;
      const docPath = (found.scope.folder && within(found.scope.folder, found.value)) || found.value;
      return `file:${found.scope.key}|${docPath}`;
    }
    const place = locate(filePath, foreignArgs?.folder || null);
    const scope = kit.scope();
    return place && scope ? `file:${scope.key}|${refOf(place)}` : null;
  }

  function previewFile(tabEntry, filePath, isRemote, foreignArgs) {
    const allTabs = poly.tabs.list();
    const myPane = allTabs.find(tab => tab.id === tabEntry.id)?.pane;
    const expectedId = expectedFileTabId(filePath, foreignArgs);
    const existingTab = expectedId ? allTabs.find(tab => tab.id === expectedId) : null;
    const keepFocus = () => {
      if (!tabEntry.leaving && tabEntry.el?.isConnected && poly.tabs.isShown(tabEntry.id)) tabEntry.ctrl?.focusStage?.();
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
    const handler = viewerFor(filePath);
    const viewOverride = typeof handler === 'string' && handler.startsWith('external:') ? 'source'
      : HTML.test(filePath) && (handler === 'browser' || handler === 'browser-external') ? 'source'
      : undefined;
    const target = otherPane ? { pane: otherPane } : { beside: { tab: tabEntry.id, side: 'right' } };
    const openedId = openFile(filePath, { preview: true, ...target, ...(viewOverride ? { view: viewOverride } : {}), ...foreignArgs });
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
      if (!tabEntry.leaving && tabEntry.el?.isConnected && poly.tabs.isShown(tabEntry.id)) tabEntry.ctrl?.focusStage?.();
    });
    return true;
  }

  async function entryMenu(tabEntry, item, helpers, foreignArgs) {
    const place = placeForAbs(item.absPath, tabEntry.scope, tabEntry.foreign);
    const isDir = item.kind === 'directory';
    const remoteName = remoteNameFor(tabEntry.scope);
    const remoteSession = poly.state.remoteSession?.remote === true;
    if (!isDir) await menuReady(place);
    const opening = [];
    if (isDir) {
      opening.push({ label: 'Open', run: () => helpers.openDir(item.absPath) });
      opening.push({ label: 'Open in new tab', run: () => openFolder(item.absPath, { mode: 'tab', fresh: true, ...foreignArgs }) });
      const located = locateFolder(item.absPath, null, tabEntry.foreign ? tabEntry.scope.param[1] : null, tabEntry.foreign ? tabEntry.scope.connection : null);
      if (located?.inTree) opening.push({ label: 'Reveal in Files', run: () => openFolder(item.absPath, { mode: 'tree', ...foreignArgs }) });
    } else {
      const views = viewActions(place);
      const handler = viewerFor(place.path);
      const isExternalViewer = typeof handler === 'string' && handler.startsWith('external:');
      if (!views.length || isExternalViewer) {
        opening.push({ label: 'Open', run: () => openFile(item.absPath, { preview: false, ...foreignArgs }) });
      } else {
        opening.push(...views);
      }
      opening.push({ label: 'Quick Preview', key: 'Space', run: () => helpers.preview(item) });
      opening.push(openWithItem(place));
    }
    opening.push({ label: 'Attach to chat', run: () => attachToChat(tabEntry, [item.absPath]) });
    if (remoteName && !remoteSession) opening.push({ label: 'Download', run: () => downloadEntries(tabEntry, [item.absPath]) });
    if (!remoteName && !remoteSession) opening.push({ label: 'Reveal in Finder', run: () => openWith('finder', place).catch(say) });
    if (isDir) {
      opening.push(canOpenTerminalAt(tabEntry.scope)
        ? { label: 'Open terminal here', run: () => openTerminalAt(item.absPath, tabEntry.scope) }
        : { label: 'Open terminal here', disabled: true, title: `On ${remoteName || 'another host'}` });
    }
    const copying = [
      outside(place) ? { label: 'Copy path', run: () => copyPath(place) } : { label: 'Copy path', items: [
        { label: 'Absolute path', run: () => copyPath(place) },
        { label: 'Relative to project', run: () => navigator.clipboard.writeText(place.path).catch(say) },
        { label: 'Relative to repo', run: async () => {
          try { const answer = await poly.get(kit.api('/api/files/repository-path', { path: place.path, folder: place.folder }, place.scope)); await navigator.clipboard.writeText(answer.path); } catch (error) { say(error); }
        } },
      ] },
    ];
    if (!isDir) {
      copying.push({ label: 'Copy file contents', run: async () => {
        try {
          const doc = getOpen().find(doc => !doc.untitled && doc.path === place.path && doc.folder === place.folder && (!place.scope || doc.scope === place.scope));
          const text = doc?.editor ? doc.editor.text() : await (await readFile(kit.api('/api/files/read', { path: place.path, folder: place.folder }, place.scope))).text();
          await navigator.clipboard.writeText(text);
          poly.ui.toast('Copied');
        } catch (error) { say(error); }
      } });
    }
    const targetDir = isDir ? item.absPath : parentDir(item.absPath);
    return [
      ...opening,
      '-',
      ...copying,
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
