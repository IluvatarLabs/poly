// Collapsible JSON / JSONL tree viewer for file tabs (`final-files/pane.js`).
// Pure DOM construction (no `innerHTML`, no external dependencies) with lazy child rendering,
// debounced key/value filtering, bounded BFS expansion, and jq-style path / value copy actions.

import { poly } from '../core.js';

const SIMPLE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_EXPAND = 400;
const CHUNK_SIZE = 200;
const STRING_PREVIEW_MAX = 500;
const JSONL_PREVIEW_MAX = 84;
const FILTER_DEBOUNCE_MS = 120;

const isContainer = value => value !== null && typeof value === 'object';
const el = (tag, className = '', text = null) => poly.ui.el(tag, className ? { class: className } : null, text);
const btn = (text, className, onclick) => poly.ui.el('button', { type: 'button', class: className, onclick }, text);

/**
 * Formats an array of object keys (strings) and array indices (numbers) into a jq-style path:
 * e.g. `['dependencies', 'react']` -> `.dependencies.react`,
 * `['dependencies', '@types/node']` -> `.dependencies["@types/node"]`,
 * `[0, 'name']` -> `.[0].name`.
 */
function formatJsonPath(segments) {
  if (!segments || !segments.length) return '.';
  let out = '';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (typeof seg === 'number') {
      out += i === 0 ? `.[${seg}]` : `[${seg}]`;
    } else if (SIMPLE_KEY.test(seg)) {
      out += `.${seg}`;
    } else {
      out += i === 0 ? `.[${JSON.stringify(seg)}]` : `[${JSON.stringify(seg)}]`;
    }
  }
  return out;
}

/**
 * Formats a JSON value for clipboard copy: raw string/primitive for leaves, pretty JSON for containers.
 */
function formatJsonValue(value) {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === undefined) return '';
  return JSON.stringify(value, null, 2);
}

/**
 * Parses standard JSON or line-delimited JSONL/NDJSON (preserving malformed JSONL lines inline as error records).
 */
function parseJsonSource(raw, { jsonl = false } = {}) {
  const text = String(raw ?? '').replace(/^\ufeff/, '');
  if (!jsonl) {
    try {
      const value = JSON.parse(text);
      let summary;
      if (Array.isArray(value)) {
        summary = `${value.length.toLocaleString()} ${value.length === 1 ? 'item' : 'items'}`;
      } else if (isContainer(value)) {
        const count = Object.keys(value).length;
        summary = `${count.toLocaleString()} ${count === 1 ? 'key' : 'keys'}`;
      } else {
        summary = value === null ? 'null' : typeof value;
      }
      return { ok: true, kind: 'json', value, summary };
    } catch (error) {
      return { ok: false, kind: 'json', error: error?.message || String(error) };
    }
  }
  const lines = text.split(/\r?\n/);
  const records = [];
  let errorCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const index = records.length;
    try {
      records.push({ index, line: i + 1, ok: true, value: JSON.parse(line) });
    } catch (error) {
      errorCount += 1;
      records.push({ index, line: i + 1, ok: false, error: error?.message || String(error), raw: line });
    }
  }
  const base = `${records.length.toLocaleString()} ${records.length === 1 ? 'line' : 'lines'}`;
  const summary = errorCount ? `${base} · ${errorCount.toLocaleString()} invalid` : base;
  return { ok: true, kind: 'jsonl', records, errorCount, summary };
}

function containerLength(value) {
  return Array.isArray(value) ? value.length : Object.keys(value).length;
}

function containerBadge(value) {
  const count = containerLength(value);
  return Array.isArray(value) ? `[${count.toLocaleString()}]` : `{${count.toLocaleString()}}`;
}

function inlinePreview(value, maxLen = JSONL_PREVIEW_MAX) {
  if (!isContainer(value)) return formatJsonValue(value);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const parts = [];
    let len = 2;
    for (let i = 0; i < value.length && i < 4; i += 1) {
      const item = value[i];
      const text = isContainer(item) ? containerBadge(item) : JSON.stringify(item);
      parts.push(text);
      len += text.length + 2;
      if (len >= maxLen) break;
    }
    const suffix = parts.length < value.length ? ', …' : '';
    const joined = `[${parts.join(', ')}${suffix}]`;
    return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
  }
  const keys = Object.keys(value);
  if (!keys.length) return '{}';
  const parts = [];
  let len = 2;
  for (let i = 0; i < keys.length && i < 4; i += 1) {
    const key = keys[i];
    const item = value[key];
    const text = isContainer(item) ? containerBadge(item) : JSON.stringify(item);
    const pair = `${key}: ${text}`;
    parts.push(pair);
    len += pair.length + 2;
    if (len >= maxLen) break;
  }
  const suffix = parts.length < keys.length ? ', …' : '';
  const joined = `{ ${parts.join(', ')}${suffix} }`;
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
}

function primitiveMatches(value, needle) {
  if (typeof value === 'string') return value.toLowerCase().includes(needle);
  if (value === null) return 'null'.includes(needle);
  return String(value).toLowerCase().includes(needle);
}

/**
 * Filters a parsed JSON or JSONL structure by substring match on keys, primitive values, or malformed JSONL lines.
 * Bounded by `maxVisits` and `maxMatches` so filtering large 1-2 MB files remains instantaneous.
 */
function filterJsonTree(parsed, rawQuery, { maxVisits = 60000, maxMatches = 2000 } = {}) {
  const needle = String(rawQuery || '').trim().toLowerCase();
  if (!needle || !parsed?.ok) return null;
  let visits = 0;
  let matches = 0;
  let capped = false;

  const hit = () => {
    matches += 1;
    if (matches >= maxMatches) capped = true;
  };

  // Iterative post-order DFS so arbitrarily deep JSON (10k+ levels) never overflows the JS call stack.
  function walkValue(rootValue, rootKeyLabel) {
    if (visits >= maxVisits || matches >= maxMatches) { capped = true; return null; }
    visits += 1;
    const rootKeyHit = rootKeyLabel !== null && String(rootKeyLabel).toLowerCase().includes(needle);
    if (!isContainer(rootValue)) {
      if (rootKeyHit || primitiveMatches(rootValue, needle)) {
        hit();
        return { matchSelf: true, children: null };
      }
      return null;
    }
    if (rootKeyHit) hit();

    const makeFrame = (value, keyHit, childKey = null, isIndex = false) => {
      const isArr = Array.isArray(value);
      const keys = isArr ? null : Object.keys(value);
      return {
        value,
        isArr,
        keys,
        len: isArr ? value.length : keys.length,
        index: 0,
        keyHit,
        childKey,
        isIndex,
        matchedChildren: [],
      };
    };

    const stack = [makeFrame(rootValue, rootKeyHit)];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.index >= frame.len || visits >= maxVisits || matches >= maxMatches) {
        if (frame.index < frame.len) capped = true;
        stack.pop();
        const result = frame.matchedChildren.length
          ? { matchSelf: frame.keyHit, children: frame.matchedChildren }
          : frame.keyHit ? { matchSelf: true, children: null } : null;
        if (!stack.length) return result;
        if (result) {
          stack[stack.length - 1].matchedChildren.push({
            key: frame.childKey,
            isIndex: frame.isIndex,
            value: frame.value,
            filter: result,
          });
        }
        continue;
      }

      const idx = frame.index;
      frame.index += 1;
      const childKey = frame.isArr ? idx : frame.keys[idx];
      const childVal = frame.isArr ? frame.value[idx] : frame.value[childKey];
      const childKeyLabel = frame.isArr ? null : childKey;

      visits += 1;
      const childKeyHit = childKeyLabel !== null && String(childKeyLabel).toLowerCase().includes(needle);
      if (!isContainer(childVal)) {
        if (childKeyHit || primitiveMatches(childVal, needle)) {
          hit();
          frame.matchedChildren.push({
            key: childKey,
            isIndex: frame.isArr,
            value: childVal,
            filter: { matchSelf: true, children: null },
          });
        }
        continue;
      }
      if (childKeyHit) hit();
      stack.push(makeFrame(childVal, childKeyHit, childKey, frame.isArr));
    }
    return null;
  }

  if (parsed.kind === 'json') {
    const root = walkValue(parsed.value, null);
    return { matches, capped, root };
  }
  const records = [];
  for (const record of parsed.records) {
    if (visits >= maxVisits || matches >= maxMatches) { capped = true; break; }
    if (!record.ok) {
      visits += 1;
      if (record.raw.toLowerCase().includes(needle) || record.error.toLowerCase().includes(needle)) {
        hit();
        records.push({ record, filter: { matchSelf: true, children: null } });
      }
      continue;
    }
    const filter = walkValue(record.value, null);
    if (filter) records.push({ record, filter });
  }
  return { matches, capped, records };
}

/**
 * Renders the collapsible JSON/JSONL tree inside `host`.
 * Returns `{ summary, snapshot, dispose }`.
 */
export function renderJsonTree(host, raw, { jsonl, onSource, toast, onError, initialState = null }) {
  const parsed = parseJsonSource(raw, { jsonl });
  if (!parsed.ok) {
    const notice = el('div', 'wb-placeholder');
    notice.append(
      el('p', 'wb-placeholder-words', `Invalid JSON: ${parsed.error}`),
      btn('View source', 'btn', () => onSource()),
    );
    host.replaceChildren(notice);
    return { summary: null, snapshot: () => initialState, dispose: () => {} };
  }
  if (parsed.kind === 'jsonl' && !parsed.records.length) {
    const notice = el('div', 'wb-placeholder');
    notice.append(
      el('p', 'wb-placeholder-words', 'This file is empty.'),
      btn('View source', 'btn', () => onSource()),
    );
    host.replaceChildren(notice);
    return { summary: parsed.summary, snapshot: () => initialState, dispose: () => {} };
  }

  let debounceTimer = null;
  let rootControllers = [];
  const expandedPaths = new Set();

  const bar = el('div', 'wb-json-bar');
  const filterInput = el('input', 'input wb-json-filter');
  filterInput.type = 'search';
  filterInput.placeholder = 'Filter keys or values…';
  filterInput.setAttribute('aria-label', 'Filter JSON keys or values');
  const matchCount = el('span', 'wb-json-count');
  matchCount.hidden = true;
  const expandBtn = btn('Expand', 'btn wb-json-btn', () => expandVisible());
  expandBtn.title = `Expand nodes (up to ${MAX_EXPAND})`;
  const collapseBtn = btn('Collapse', 'btn wb-json-btn', () => collapseAll());
  collapseBtn.title = 'Collapse back to root';
  const stats = el('span', 'wb-json-stats', parsed.summary);
  bar.append(filterInput, matchCount, expandBtn, collapseBtn, stats);

  const treeEl = el('div', 'wb-json-tree');
  treeEl.setAttribute('role', 'tree');

  host.replaceChildren(bar, treeEl);

  const copy = (text, label) => navigator.clipboard.writeText(text).then(() => toast(label), onError);
  // "Show N more", and "Show all" where that is still few: `append` draws the next `count`.
  function pager(remaining, append) {
    const row = el('div', 'wb-json-pager');
    const more = (label, count) => btn(label, 'wb-json-more', event => { event.stopPropagation(); row.remove(); append(count); });
    row.append(more(`Show ${Math.min(CHUNK_SIZE, remaining).toLocaleString()} more (${remaining.toLocaleString()} remaining)`, CHUNK_SIZE));
    if (remaining > CHUNK_SIZE && remaining <= 2000) row.append(more('Show all', remaining));
    return row;
  }

  function makeActions(segments, copyVal) {
    const actions = el('span', 'wb-json-actions');
    const pathStr = formatJsonPath(segments);
    const pathBtn = btn('Copy path', 'wb-json-act', event => {
      event.stopPropagation();
      copy(pathStr, 'Copied path');
    });
    pathBtn.title = `Copy path (${pathStr})`;
    pathBtn.setAttribute('aria-label', `Copy path ${pathStr}`);
    const valBtn = btn('Copy value', 'wb-json-act', event => {
      event.stopPropagation();
      copy(copyVal(), 'Copied value');
    });
    valBtn.title = 'Copy value';
    valBtn.setAttribute('aria-label', 'Copy value');
    actions.append(pathBtn, valBtn);
    return actions;
  }

  function renderPrimitiveValue(value) {
    if (typeof value === 'string') {
      const full = JSON.stringify(value);
      const wrap = el('span', 'wb-json-val wb-json-string');
      if (full.length <= STRING_PREVIEW_MAX) {
        wrap.textContent = full;
        return wrap;
      }
      const textSpan = el('span', '', `${full.slice(0, STRING_PREVIEW_MAX)}…"`);
      const more = btn(`Show all (${value.length.toLocaleString()} chars)`, 'wb-json-more', event => {
        event.stopPropagation();
        textSpan.textContent = full;
        more.remove();
      });
      wrap.append(textSpan, more);
      return wrap;
    }
    if (typeof value === 'number') return el('span', 'wb-json-val wb-json-number', String(value));
    if (typeof value === 'boolean') return el('span', 'wb-json-val wb-json-bool', String(value));
    return el('span', 'wb-json-val wb-json-null', 'null');
  }

  function renderErrorNode(record, matchSelf = false) {
    const item = el('div', 'wb-json-node');
    item.setAttribute('role', 'treeitem');
    const row = el('div', `wb-json-row wb-json-row-error${matchSelf ? ' wb-json-match' : ''}`);
    row.append(el('span', 'wb-json-spacer'));
    const idx = el('span', 'wb-json-index', `[${record.index}]`);
    idx.title = `Line ${record.line}`;
    row.append(idx, el('span', 'wb-json-colon', ': '));
    const err = el('span', 'wb-json-error', `Invalid JSON (line ${record.line}): ${record.error}`);
    const rawSnippet = record.raw.length > 100 ? `${record.raw.slice(0, 100)}…` : record.raw;
    const rawSpan = el('span', 'wb-json-preview', rawSnippet);
    row.append(err, rawSpan, makeActions([record.index], () => record.raw));
    item.append(row);
    return { el: item, isContainer: false };
  }

  function renderNode({ key, isIndex = false, isJsonlLine = false, lineNumber = null, value, segments, filter = null, initialExpand = false, autoExpandBudget = null, savedExpanded = null }) {
    const item = el('div', 'wb-json-node');
    item.setAttribute('role', 'treeitem');
    const pathKey = formatJsonPath(segments);
    const container = isContainer(value);
    const totalCount = container ? containerLength(value) : 0;
    const hasChildren = container && (filter?.children ? filter.children.length > 0 : totalCount > 0);
    const row = el('div', `wb-json-row${hasChildren ? ' wb-json-expandable' : ''}${filter?.matchSelf ? ' wb-json-match' : ''}`);

    let expanded = false;
    let built = false;
    let toggleBtn = null;
    let childrenEl = null;
    let previewEl = null;
    const childControllers = [];

    if (hasChildren) {
      toggleBtn = el('button', 'wb-json-toggle');
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-label', 'Toggle node');
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.addEventListener('click', event => {
        event.stopPropagation();
        setExpanded(!expanded);
      });
      row.append(toggleBtn);
    } else {
      row.append(el('span', 'wb-json-spacer'));
    }

    if (key !== null && key !== undefined) {
      if (isJsonlLine) {
        const idx = el('span', 'wb-json-index', `[${key}]`);
        if (lineNumber) idx.title = `Line ${lineNumber}`;
        row.append(idx, el('span', 'wb-json-colon', ': '));
      } else if (isIndex) {
        row.append(el('span', 'wb-json-index', String(key)), el('span', 'wb-json-colon', ': '));
      } else {
        row.append(el('span', 'wb-json-key', String(key)), el('span', 'wb-json-colon', ': '));
      }
    }

    if (container) {
      const badge = el('span', 'wb-json-summary', containerBadge(value));
      row.append(badge);
      if (hasChildren && (isJsonlLine || key === null)) {
        previewEl = el('span', 'wb-json-preview', inlinePreview(value));
        row.append(previewEl);
      }
    } else {
      row.append(renderPrimitiveValue(value));
    }

    row.append(makeActions(segments, () => formatJsonValue(value)));
    item.append(row);

    if (hasChildren) {
      row.addEventListener('click', event => {
        if (event.target.closest?.('button')) return;
        if (window.getSelection?.()?.toString()) return;
        setExpanded(!expanded);
      });
    }

    function entriesList() {
      if (filter?.children) return filter.children;
      if (Array.isArray(value)) {
        return value.map((v, i) => ({ key: i, isIndex: true, value: v, filter: null }));
      }
      return Object.keys(value).map(k => ({ key: k, isIndex: false, value: value[k], filter: null }));
    }

    function populateChildren() {
      if (built) return;
      built = true;
      childrenEl = el('div', 'wb-json-children');
      childrenEl.setAttribute('role', 'group');
      const entries = entriesList();
      let rendered = 0;

      const appendBatch = count => {
        const frag = document.createDocumentFragment();
        const end = Math.min(entries.length, rendered + count);
        for (let i = rendered; i < end; i += 1) {
          const entry = entries[i];
          const childSegs = [...segments, entry.key];
          const childPath = formatJsonPath(childSegs);
          const fromSaved = Boolean(savedExpanded && savedExpanded.has(childPath));
          const fromFilter = Boolean(entry.filter?.children?.length && autoExpandBudget && autoExpandBudget.left > 0);
          const shouldExpand = fromSaved || fromFilter;
          if (!fromSaved && fromFilter) autoExpandBudget.left -= 1;
          const ctrl = renderNode({
            key: entry.key,
            isIndex: entry.isIndex,
            value: entry.value,
            segments: childSegs,
            filter: entry.filter,
            initialExpand: shouldExpand,
            autoExpandBudget,
            savedExpanded,
          });
          childControllers.push(ctrl);
          frag.append(ctrl.el);
        }
        rendered = end;
        childrenEl.append(frag);
        const remaining = entries.length - rendered;
        if (remaining > 0) childrenEl.append(pager(remaining, appendBatch));
      };

      appendBatch(CHUNK_SIZE);
      item.append(childrenEl);
    }

    function setExpanded(next) {
      if (!hasChildren) return;
      expanded = next;
      if (expanded) expandedPaths.add(pathKey);
      else expandedPaths.delete(pathKey);
      item.setAttribute('aria-expanded', String(expanded));
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      if (previewEl) previewEl.hidden = expanded;
      if (expanded) {
        populateChildren();
        childrenEl.hidden = false;
      } else if (childrenEl) {
        childrenEl.hidden = true;
      }
    }

    if (hasChildren) item.setAttribute('aria-expanded', 'false');
    if (initialExpand && hasChildren) setExpanded(true);

    return {
      el: item,
      isContainer: hasChildren,
      isExpanded: () => expanded,
      setExpanded,
      children: () => childControllers,
    };
  }

  function syncExpandControls() {
    const hasExpandable = rootControllers.some(ctrl => ctrl.isContainer);
    expandBtn.disabled = !hasExpandable;
    collapseBtn.disabled = !hasExpandable;
  }

  function renderTree(filterResult = null, savedExpanded = null) {
    rootControllers = [];
    expandedPaths.clear();
    const frag = document.createDocumentFragment();
    const autoExpandBudget = filterResult ? { left: MAX_EXPAND } : null;

    if (parsed.kind === 'json') {
      if (filterResult && !filterResult.root) {
        treeEl.replaceChildren(el('p', 'wb-json-empty', 'No matching keys or values.'));
        syncExpandControls();
        return;
      }
      const rootFilter = filterResult ? filterResult.root : null;
      const rootCtrl = renderNode({
        key: null,
        value: parsed.value,
        segments: [],
        filter: rootFilter,
        initialExpand: savedExpanded ? savedExpanded.has('.') : true,
        autoExpandBudget,
        savedExpanded,
      });
      rootControllers.push(rootCtrl);
      frag.append(rootCtrl.el);
      treeEl.replaceChildren(frag);
      syncExpandControls();
      return;
    }

    // JSONL: render indexed lines `[0]`, `[1]`, … with chunked pagination for large files.
    const items = filterResult
      ? filterResult.records
      : parsed.records.map(record => ({ record, filter: null }));

    if (!items.length) {
      treeEl.replaceChildren(el('p', 'wb-json-empty', 'No matching keys or values.'));
      syncExpandControls();
      return;
    }

    let rendered = 0;
    const appendLines = count => {
      const batch = document.createDocumentFragment();
      const end = Math.min(items.length, rendered + count);
      for (let i = rendered; i < end; i += 1) {
        const { record, filter } = items[i];
        let ctrl;
        if (!record.ok) {
          ctrl = renderErrorNode(record, Boolean(filter?.matchSelf));
        } else {
          const linePath = formatJsonPath([record.index]);
          const fromSaved = Boolean(savedExpanded && savedExpanded.has(linePath));
          const fromFilter = Boolean(filter?.children?.length && autoExpandBudget && autoExpandBudget.left > 0);
          const shouldExpand = fromSaved || fromFilter;
          if (!fromSaved && fromFilter) autoExpandBudget.left -= 1;
          ctrl = renderNode({
            key: record.index,
            isIndex: true,
            isJsonlLine: true,
            lineNumber: record.line,
            value: record.value,
            segments: [record.index],
            filter,
            initialExpand: shouldExpand,
            autoExpandBudget,
            savedExpanded,
          });
        }
        rootControllers.push(ctrl);
        batch.append(ctrl.el);
      }
      rendered = end;
      treeEl.append(batch);
      syncExpandControls();
      const remaining = items.length - rendered;
      if (remaining > 0) treeEl.append(pager(remaining, appendLines));
    };

    treeEl.replaceChildren();
    appendLines(CHUNK_SIZE);
  }

  // Breadth-first expansion capped at MAX_EXPAND newly expanded container nodes so large files never freeze.
  function expandVisible() {
    let expandedCount = 0;
    const queue = [...rootControllers];
    for (let head = 0; head < queue.length && expandedCount < MAX_EXPAND && head < MAX_EXPAND * 20; head += 1) {
      const ctrl = queue[head];
      if (!ctrl.isContainer) continue;
      if (!ctrl.isExpanded()) {
        ctrl.setExpanded(true);
        expandedCount += 1;
      }
      for (const child of ctrl.children()) queue.push(child);
    }
  }

  function collapseAll() {
    const keepRoot = parsed.kind === 'json';
    const stack = rootControllers.map(ctrl => ({ ctrl, keepOpen: keepRoot }));
    while (stack.length) {
      const { ctrl, keepOpen } = stack.pop();
      if (!ctrl.isContainer) continue;
      for (const child of ctrl.children()) stack.push({ ctrl: child, keepOpen: false });
      ctrl.setExpanded(keepOpen);
    }
  }

  function applyFilter(savedExpanded = null) {
    const q = filterInput.value.trim();
    if (!q) {
      matchCount.hidden = true;
      matchCount.textContent = '';
      renderTree(null, savedExpanded);
      return;
    }
    const result = filterJsonTree(parsed, q);
    matchCount.hidden = false;
    if (!result || result.matches === 0) {
      matchCount.textContent = 'No matches';
    } else {
      const count = `${result.matches.toLocaleString()}${result.capped ? '+' : ''}`;
      matchCount.textContent = `${count} ${result.matches === 1 && !result.capped ? 'match' : 'matches'}`;
    }
    renderTree(result, savedExpanded);
  }

  filterInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => applyFilter(), FILTER_DEBOUNCE_MS);
  });
  filterInput.addEventListener('keydown', event => {
    if (event.key === 'Escape' && filterInput.value) {
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(debounceTimer);
      filterInput.value = '';
      applyFilter();
    }
  });

  const savedExpanded = Array.isArray(initialState?.expandedPaths) ? new Set(initialState.expandedPaths) : null;
  if (typeof initialState?.filter === 'string' && initialState.filter) {
    filterInput.value = initialState.filter;
    applyFilter(savedExpanded);
  } else {
    renderTree(null, savedExpanded);
  }
  if (initialState?.scrollTop > 0) treeEl.scrollTop = initialState.scrollTop;
  if (initialState?.filterFocused) {
    filterInput.focus({ preventScroll: true });
    if (typeof initialState.filterStart === 'number' && typeof initialState.filterEnd === 'number') {
      try { filterInput.setSelectionRange(initialState.filterStart, initialState.filterEnd); } catch {}
    }
  }

  return {
    summary: parsed.summary,
    snapshot: () => ({
      filter: filterInput.value,
      expandedPaths: [...expandedPaths],
      scrollTop: treeEl.scrollTop,
      filterFocused: document.activeElement === filterInput,
      filterStart: filterInput.selectionStart,
      filterEnd: filterInput.selectionEnd,
    }),
    dispose: () => clearTimeout(debounceTimer),
  };
}
