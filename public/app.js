import { matchesSearch } from './search.js';

const MOBILE_SIDEBAR_QUERY = '(max-width: 820px)';
const MOBILE_SIDEBAR_MEDIA = window.matchMedia?.(MOBILE_SIDEBAR_QUERY);
const TOUCH_EDITOR_MEDIA = window.matchMedia?.('(pointer: coarse)');
const DRAWER_FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');
const MONACO_THEME = 'openclaw-cms';
const REFRESH_INTERVAL_MS = 5000;
const AUTOSAVE_DEBOUNCE_MS = 1200;
const AUTOSAVE_RETRY_MS = 5000;
const EDITOR_TOUCH_SCROLL_SPEED = 1.65;

const state = {
  files: [],
  current: null,
  original: '',
  baseHash: '',
  navigationRequestId: 0,
  contentRevision: 0,
  saveConflict: false,
  activeCategory: 'all',
  sidebarConfig: null,
  expandedSections: new Set(),
  collapsedInFilter: new Set(),
  expandedSkills: new Set(),
  expandedChipGroups: new Set(['Personal agents', 'Sub-agents']),
  sidebarOpen: false,
  saving: false,
  monaco: null,
  editor: null,
  model: null,
  panelMode: null,
  panelRequest: null,
  lastPreviewContent: null,
  diskRefreshInFlight: false,
  autosaveTimer: null,
  savePromise: null,
  saveToastTimer: null,
  autosaveError: '',
  lastExternalChangeHash: '',
  lastAutoRefreshError: '',
};

const els = {
  main: document.querySelector('.main'),
  sidebar: document.querySelector('#filePicker'),
  sidebarBackdrop: document.querySelector('#sidebarBackdrop'),
  sidebarToggle: document.querySelector('#sidebarToggle'),
  sidebarClose: document.querySelector('#sidebarClose'),
  filter: document.querySelector('#filter'),
  clearFilter: document.querySelector('#clearFilter'),
  searchStatus: document.querySelector('#searchStatus'),
  categoryTabs: document.querySelector('#categoryTabs'),
  fileCount: document.querySelector('#fileCount'),
  fileList: document.querySelector('#fileList'),
  currentPath: document.querySelector('#currentPath'),
  meta: document.querySelector('#meta'),
  editorHost: document.querySelector('#editor'),
  editorFallback: document.querySelector('#editorFallback'),
  panel: document.querySelector('#panel'),
  panelDrawer: document.querySelector('#panelDrawer'),
  panelOpen: document.querySelector('#panelOpen'),
  mobileFileName: document.querySelector('#mobileFileName'),
  panelBody: document.querySelector('#panelBody'),
  panelClose: document.querySelector('#panelClose'),
  panelResize: document.querySelector('#panelResize'),
  detailsToggle: document.querySelector('#detailsToggle'),
  previewToggle: document.querySelector('#previewToggle'),
  details: document.querySelector('#details'),
  fileName: document.querySelector('#fileName'),
  fileInfo: document.querySelector('#fileInfo'),
  githubLink: document.querySelector('#githubLink'),
  preview: document.querySelector('#preview'),
  notice: document.querySelector('#notice'),
  saveStatus: document.querySelector('#saveStatus'),
  copyLink: document.querySelector('#copyLink'),
};

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isMobileSidebar() {
  return Boolean(MOBILE_SIDEBAR_MEDIA?.matches);
}

function isTouchEditorMode() {
  return Boolean(isMobileSidebar() || TOUCH_EDITOR_MEDIA?.matches);
}

function getEditorValue() {
  if (state.model) return state.model.getValue();
  return els.editorFallback.value || '';
}

function setEditorValue(value) {
  const nextValue = String(value ?? '');
  if (state.model) {
    if (state.model.getValue() !== nextValue) state.model.setValue(nextValue);
    return;
  }
  els.editorFallback.value = nextValue;
}

function focusEditor() {
  if (state.editor) {
    state.editor.focus();
    return;
  }
  els.editorFallback.focus({ preventScroll: true });
}

function isDirty() {
  return Boolean(state.current) && !state.current.readOnly && getEditorValue() !== state.original;
}

function formatTokenCount(tokens) {
  const value = Number(tokens);
  if (!Number.isFinite(value)) return 'Token count unavailable';
  return `${value.toLocaleString('en-US')} ${value === 1 ? 'token' : 'tokens'}`;
}

function setNotice(message, kind = '') {
  els.notice.textContent = message || '';
  els.notice.className = `notice ${kind}`.trim();
  els.notice.classList.toggle('hidden', !message);
}

function clearAutosaveTimer() {
  if (!state.autosaveTimer) return;
  window.clearTimeout(state.autosaveTimer);
  state.autosaveTimer = null;
}

function hasPendingSave() {
  return Boolean(state.current) && (state.saving || Boolean(state.autosaveTimer) || isDirty());
}

function updateSaveStatus(saved = false) {
  const { current, autosaveError, saveConflict } = state;
  if (!current || current.readOnly || autosaveError || saveConflict || isDirty()) {
    window.clearTimeout(state.saveToastTimer);
    state.saveToastTimer = null;
    els.saveStatus.textContent = current?.readOnly ? 'Read-only' : '';
    els.saveStatus.classList.remove('saved');
  } else if (saved) {
    window.clearTimeout(state.saveToastTimer);
    els.saveStatus.textContent = 'Saved';
    els.saveStatus.classList.add('saved');
    state.saveToastTimer = window.setTimeout(() => {
      els.saveStatus.textContent = '';
      els.saveStatus.classList.remove('saved');
      state.saveToastTimer = null;
    }, 2000);
  } else if (!state.saveToastTimer) {
    els.saveStatus.textContent = '';
  }
}

function scheduleAutosave({ delay = AUTOSAVE_DEBOUNCE_MS } = {}) {
  clearAutosaveTimer();
  if (!state.current || state.saving || state.saveConflict || !isDirty()) {
    updateSaveStatus();
    return;
  }

  state.autosaveTimer = window.setTimeout(() => {
    state.autosaveTimer = null;
    saveCurrent({ automatic: true }).catch((error) => setNotice(error.message, 'error'));
    updateSaveStatus();
  }, delay);
  updateSaveStatus();
}

function shouldRetrySave(error) {
  const status = Number(error?.status || 0);
  return ![409, 413, 422].includes(status);
}

async function flushPendingSave() {
  clearAutosaveTimer();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!state.current) return true;

    if (state.current.readOnly) {
      updateSaveStatus();
      return true;
    } else if (state.saving) {
      const ok = await (state.savePromise || Promise.resolve(false));
      if (!ok) return false;
      continue;
    }

    if (!isDirty()) {
      updateSaveStatus();
      return true;
    }

    const ok = await saveCurrent({ automatic: true });
    if (!ok) return false;
  }

  return !hasPendingSave();
}

async function saveBeforeNavigation(actionLabel) {
  if (!hasPendingSave()) return true;

  if (!state.saveConflict) {
    setNotice(`Saving before ${actionLabel}…`);
    if (await flushPendingSave()) return true;
  }
  if (state.saveConflict && window.confirm('The file changed on disk. Discard unsaved changes and open the requested file? Cancel to keep and copy your edits.')) {
    return true;
  }
  setNotice('Your edits are still open. To resolve a conflict, copy your edits, then reopen the file and confirm that you want to discard the draft.', 'error');
  focusEditor();
  return false;
}

function focusDrawerSearch() {
  window.setTimeout(() => {
    if (!isMobileSidebar() || !state.sidebarOpen) return;
    els.filter.focus({ preventScroll: true });
  }, 0);
}

function syncSidebarMode() {
  const mobile = isMobileSidebar();
  if (mobile) els.panelOpen.setAttribute('aria-haspopup', 'dialog');
  else els.panelOpen.removeAttribute('aria-haspopup');
  const open = mobile && state.sidebarOpen;

  if (!mobile) state.sidebarOpen = false;

  document.body.classList.toggle('drawer-open', open);
  els.sidebar.classList.toggle('is-open', open);
  els.sidebarBackdrop.hidden = !open;
  els.sidebarBackdrop.classList.toggle('is-visible', open);
  els.sidebarToggle.setAttribute('aria-expanded', String(open));
  els.sidebarToggle.setAttribute('aria-label', open ? 'Close file picker' : 'Open file picker');
  els.sidebarToggle.classList.toggle('is-open', open);

  if (mobile) {
    els.sidebar.setAttribute('role', 'dialog');
    els.sidebar.setAttribute('aria-modal', 'true');
    els.sidebar.setAttribute('aria-hidden', open ? 'false' : 'true');
    els.sidebar.inert = !open;
  } else {
    els.sidebar.removeAttribute('role');
    els.sidebar.removeAttribute('aria-modal');
    els.sidebar.removeAttribute('aria-hidden');
    els.sidebar.inert = false;
    els.sidebarBackdrop.hidden = true;
    els.sidebarBackdrop.classList.remove('is-visible');
  }
}

function setSidebarOpen(open, { focus = true, returnFocus = true } = {}) {
  state.sidebarOpen = Boolean(open) && isMobileSidebar();
  syncSidebarMode();

  if (state.sidebarOpen) {
    if (focus) focusDrawerSearch();
    return;
  }

  if (returnFocus && isMobileSidebar()) {
    els.sidebarToggle.focus({ preventScroll: true });
  }
}

function getDrawerFocusables() {
  const candidates = [...els.sidebar.querySelectorAll(DRAWER_FOCUSABLE_SELECTOR)];
  return candidates.filter((node) => (
    node &&
    !node.disabled &&
    !node.closest('[hidden]') &&
    !node.closest('.hidden') &&
    node.getClientRects().length > 0
  ));
}

function handleDrawerKeydown(event) {
  if (!isMobileSidebar() || !state.sidebarOpen) return;

  if (event.key === 'Escape') {
    event.preventDefault();
    setSidebarOpen(false);
    return;
  }

  if (event.key !== 'Tab') return;

  const focusables = getDrawerFocusables();
  if (!focusables.length) return;

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function scrollMainSurface(deltaX, deltaY) {
  if (!deltaX && !deltaY) return;

  let remainingX = deltaX;
  let remainingY = deltaY;
  const main = els.main;
  if (main) {
    const beforeLeft = main.scrollLeft;
    const beforeTop = main.scrollTop;
    main.scrollBy({ left: deltaX, top: deltaY, behavior: 'auto' });
    remainingX -= main.scrollLeft - beforeLeft;
    remainingY -= main.scrollTop - beforeTop;
  }

  if (Math.abs(remainingX) > 0.5 || Math.abs(remainingY) > 0.5) {
    window.scrollBy({ left: remainingX, top: remainingY, behavior: 'auto' });
  }
}

function scrollEditorSurface(deltaX, deltaY) {
  if (!state.editor || (!deltaX && !deltaY)) return { consumedX: 0, consumedY: 0 };

  const beforeLeft = state.editor.getScrollLeft();
  const beforeTop = state.editor.getScrollTop();
  const layout = state.editor.getLayoutInfo();
  const maxLeft = Math.max(0, state.editor.getScrollWidth() - layout.width);
  const maxTop = Math.max(0, state.editor.getScrollHeight() - layout.height);
  const targetLeft = Math.min(Math.max(beforeLeft + deltaX, 0), maxLeft);
  const targetTop = Math.min(Math.max(beforeTop + deltaY, 0), maxTop);

  state.editor.setScrollPosition({
    scrollLeft: targetLeft,
    scrollTop: targetTop,
  }, state.monaco?.editor?.ScrollType?.Immediate);

  return {
    consumedX: targetLeft - beforeLeft,
    consumedY: targetTop - beforeTop,
  };
}

function scrollEditorThenMain(deltaX, deltaY) {
  const consumed = scrollEditorSurface(deltaX, deltaY);
  const remainingX = deltaX - consumed.consumedX;
  const remainingY = deltaY - consumed.consumedY;

  if (Math.abs(remainingX) > 0.5 || Math.abs(remainingY) > 0.5) {
    scrollMainSurface(remainingX, remainingY);
  }
}

function focusEditorAtClientPoint(clientX, clientY) {
  if (!state.editor) return;

  const target = state.editor.getTargetAtClientPoint?.(clientX, clientY);
  if (target?.position) state.editor.setPosition(target.position, 'touch');
  state.editor.focus();
}

function isEditorGestureEvent(event) {
  const target = event.initialTarget || event.target;
  return Boolean(isTouchEditorMode() && target && els.editorHost.contains(target));
}

function handleEditorGestureChange(event) {
  if (!isEditorGestureEvent(event)) return;

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();

  const deltaX = -(event.translationX || 0) * EDITOR_TOUCH_SCROLL_SPEED;
  const deltaY = -(event.translationY || 0) * EDITOR_TOUCH_SCROLL_SPEED;
  scrollEditorThenMain(deltaX, deltaY);
}

function handleEditorGestureTap(event) {
  if (!isEditorGestureEvent(event)) return;

  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();
  focusEditorAtClientPoint(event.pageX, event.pageY);
}

function isMarkdown(file) {
  return /\.(md|markdown)$/i.test(file.path);
}

function renderDetails() {
  const file = state.current;
  const name = baseName(file.path);
  const extension = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
  const info = [
    ['Type', isMarkdown(file) ? 'Markdown' : extension || 'File'],
    ['Location', folderName(file.path)],
    ['Access', file.readOnly ? 'Read-only' : 'Can edit'],
    ['Size', file.size.toLocaleString('en-US') + (file.size === 1 ? ' byte' : ' bytes')],
    ['Modified', new Date(file.mtime).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })],
    ['Estimated tokens', formatTokenCount(file.tokens)],
  ];
  els.fileName.textContent = name;
  els.fileInfo.innerHTML = info.map(([key, value]) =>
    `<dt>${key}</dt><dd>${escapeHtml(value)}</dd>`
  ).join('');
}

async function loadGithubLink(path) {
  state.panelRequest = new AbortController();
  const { signal } = state.panelRequest;
  try {
    const { url } = await api('/api/github?path=' + encodeURIComponent(path), { signal });
    if (!signal.aborted && url) {
      els.githubLink.href = url;
      els.githubLink.hidden = false;
    }
  } catch {
    // File details remain available without Git metadata.
  }
}

function setPanel(mode) {
  const markdown = isMarkdown(state.current);
  if (mode === 'preview' && !markdown) mode = 'details';
  state.panelRequest?.abort();
  state.panelMode = mode;
  state.lastPreviewContent = null;
  els.previewToggle.hidden = !markdown;
  for (const [tab, selected] of [[els.detailsToggle, mode === 'details'], [els.previewToggle, mode === 'preview']]) {
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  els.panel.hidden = els.panelResize.hidden = !mode;
  els.details.hidden = mode !== 'details';
  els.preview.hidden = mode !== 'preview';
  els.preview.replaceChildren();
  els.githubLink.hidden = true;
  els.githubLink.removeAttribute('href');
  if (!mode) return;

  els.panelBody.scrollTop = 0;
  if (mode === 'details') {
    renderDetails();
    loadGithubLink(state.current.path);
  } else {
    els.preview.textContent = 'Loading preview…';
    showPreview();
  }
}

function closePanel() {
  if (els.panelDrawer.open) {
    els.panelDrawer.close();
    els.panelResize.after(els.panel);
  }
  setPanel(null);
  els.panelOpen.focus({ preventScroll: true });
}

function resizePanel(percent) {
  const size = Math.max(30, Math.min(65, Math.round(percent)));
  els.panel.style.flexBasis = size + '%';
  els.panelResize.setAttribute('aria-valuenow', String(size));
}

function handleResizeKey(event) {
  const size = Number(els.panelResize.getAttribute('aria-valuenow'));
  if (event.key === 'ArrowLeft') resizePanel(size + 2);
  else if (event.key === 'ArrowRight') resizePanel(size - 2);
  else if (event.key === 'Home') resizePanel(30);
  else if (event.key === 'End') resizePanel(65);
  else return;
  event.preventDefault();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body ? { 'content-type': 'application/json', 'x-context-cms': '1' } : undefined,
    ...options,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    const details = payload.details?.length ? `\n\nDetails: ${payload.details.join(', ')}` : '';
    const error = new Error(`${payload.error || response.statusText || 'API error'}${details}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function currentQuery() {
  return els.filter.value.trim();
}

function filteredBySearch() {
  const query = currentQuery();
  return state.files.filter((file) => matchesSearch(file, query));
}

function visibleFiles() {
  const searched = filteredBySearch();
  if (state.activeCategory === 'all') return searched;
  return searched.filter((file) => file.category === state.activeCategory);
}

function baseName(relPath) {
  return relPath.split('/').filter(Boolean).pop() || relPath;
}

function folderName(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/') || 'root';
}

function skillEntries() {
  const entries = new Map();
  for (const file of state.files) {
    if (!file.path.endsWith('/SKILL.md')) continue;
    const [root, segment, ...rest] = file.path.split('/');
    const kind = state.sidebarConfig?.rootKinds?.[root];
    if (kind === 'skill' || (kind === 'workspace' && segment === 'skills' && rest.length >= 2)) {
      entries.set(folderName(file.path), file);
    }
  }
  return entries;
}

function buildTree(files) {
  const root = { name: '', children: new Map(), files: [], isRoot: true };
  if (!currentQuery() && state.activeCategory === 'extra-skills') {
    for (const id of state.sidebarConfig?.extraSkillRoots || []) {
      root.children.set(id, { name: id, children: new Map(), files: [] });
    }
  }
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (!node.children.has(seg)) {
        node.children.set(seg, { name: seg, children: new Map(), files: [] });
      }
      node = node.children.get(seg);
    }
    node.files.push(file);
  }
  return root;
}

function sortedFolders(node) {
  const order = node.isRoot ? state.sidebarConfig?.folderOrder || [] : [];
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...node.children.entries()].sort(([a], [b]) => {
    const difference = (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity);
    return difference || a.localeCompare(b, 'en');
  });
}

function sortedFiles(node) {
  return node.files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

function folderId(folderPath) {
  return `folder-${encodeURIComponent(folderPath)}`;
}

function isFolderExpanded(folderPath, query) {
  if (query || state.activeCategory !== 'all') return !state.collapsedInFilter.has(folderPath);
  return state.expandedSections.has(folderPath);
}

function expandFoldersForPath(filePath) {
  if (!filePath) return;
  const parts = filePath.split('/');
  const entries = skillEntries();
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? acc + '/' + parts[i] : parts[i];
    state.expandedSections.add(acc);
    state.collapsedInFilter.delete(acc);
    const entry = entries.get(acc);
    if (entry && entry.path !== filePath) state.expandedSkills.add(acc);
  }
}

function searchHighlightTokens() {
  return currentQuery()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1)
    .slice(0, 8);
}

function highlightText(value) {
  const text = String(value || '');
  const lowerText = text.toLowerCase();
  const ranges = [];

  for (const rawToken of searchHighlightTokens()) {
    const token = rawToken.toLowerCase();
    let start = lowerText.indexOf(token);
    while (start !== -1) {
      ranges.push([start, start + token.length]);
      start = lowerText.indexOf(token, start + token.length);
    }
  }

  if (!ranges.length) return escapeHtml(text);

  ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  const merged = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (!previous || range[0] > previous[1]) {
      merged.push([...range]);
    } else {
      previous[1] = Math.max(previous[1], range[1]);
    }
  }

  let html = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    html += escapeHtml(text.slice(cursor, start));
    html += `<mark>${escapeHtml(text.slice(start, end))}</mark>`;
    cursor = end;
  }
  html += escapeHtml(text.slice(cursor));
  return html;
}

function renderChip(key, label, isActive, count) {
  const countHtml = typeof count === 'number'
    ? `<strong class="chip-count" aria-label="${count} ${count === 1 ? 'file' : 'files'}">${count}</strong>`
    : '';
  return `
    <button type="button" class="category-chip ${isActive ? 'active' : ''}" data-category="${escapeHtml(key)}" aria-pressed="${isActive}">
      <span class="chip-label">${escapeHtml(label)}</span>${countHtml}
    </button>
  `;
}

function renderCategoryTabs(searchedFiles = filteredBySearch()) {
  const config = state.sidebarConfig;
  if (!config) { els.categoryTabs.innerHTML = ''; return; }

  const counts = searchedFiles.reduce((acc, file) => {
    acc[file.category] = (acc[file.category] || 0) + 1;
    return acc;
  }, { all: searchedFiles.length });

  let html = '';
  for (const group of config.groups) {
    if (group.type === 'all') {
      html += `<div class="chips-all">${renderChip('all', group.label, state.activeCategory === 'all', counts.all || 0)}</div>`;
      continue;
    }
    const groupCount = (group.chips || []).reduce((sum, c) => sum + (counts[c.key] || 0), 0);
    const hasActive = group.chips?.some((c) => state.activeCategory === c.key);
    const isOpen = hasActive || state.expandedChipGroups.has(group.header);
    html += `<details class="chips-group" data-chip-group="${escapeHtml(group.header)}" ${isOpen ? 'open' : ''}>`;
    html += `<summary><span class="chips-chevron" aria-hidden="true">&#9654;</span>${escapeHtml(group.header)}<span class="chips-group-count">${groupCount}</span></summary>`;
    html += '<div class="chips-grid">';
    for (const chip of group.chips) {
      html += renderChip(chip.key, chip.label, state.activeCategory === chip.key);
    }
    html += '</div></details>';
  }

  els.categoryTabs.innerHTML = html;
}

function renderFileCount(visible, searched) {
  const query = currentQuery();
  const showCategory = state.activeCategory !== 'all';

  if (query) {
    els.fileCount.innerHTML = `<span>${searched.length} ${searched.length === 1 ? 'match' : 'matches'} for “${escapeHtml(query)}”</span>`;
  } else if (showCategory) {
    els.fileCount.innerHTML = `<span class="category-pill">${escapeHtml(state.activeCategory)}</span>`;
  } else {
    els.fileCount.textContent = '';
  }
}

function renderSearchState(visible, searched) {
  const query = currentQuery();
  els.clearFilter.hidden = !query;
  els.clearFilter.disabled = !query;

  if (!query) {
    els.searchStatus.textContent = '';
    return;
  }

  const scope = state.activeCategory === 'all'
    ? `${searched.length} ${searched.length === 1 ? 'match' : 'matches'}`
    : `${visible.length} shown here · ${searched.length} total`;
  els.searchStatus.textContent = `Search for “${query}”: ${scope}.`;
}

function renderLoadingState() {
  els.categoryTabs.innerHTML = '';
  els.fileCount.textContent = 'Loading…';
  els.fileList.innerHTML = '<div class="loading-list" role="status">Loading…</div>';
  renderSearchState([], []);
}

function renderLoadErrorState() {
  els.categoryTabs.innerHTML = '';
  els.fileCount.textContent = 'Files not loaded';
  els.fileList.innerHTML = `
    <div class="empty-list" role="alert">
      <strong>File list unavailable</strong>
      <span>Check the error message and try again.</span>
    </div>
  `;
}

function emptyListHtml(query) {
  const categoryLabel = state.activeCategory === 'all' ? 'all categories' : state.activeCategory;
  const escapedQuery = escapeHtml(query);
  const escapedCategory = escapeHtml(categoryLabel);

  if (query) {
    const details = state.activeCategory === 'all'
      ? `No files match “${escapedQuery}”.`
      : `No files match “${escapedQuery}” in ${escapedCategory}.`;
    return `
      <div class="empty-list" role="status">
        <strong>No results</strong>
        <span>${details}</span>
        <button type="button" class="empty-clear" data-clear-search>Clear search</button>
      </div>
    `;
  }

  return `
    <div class="empty-list" role="status">
      <strong>No files here</strong>
      <span>No files are visible in ${escapedCategory}.</span>
    </div>
  `;
}

function scheduleFrame(callback) {
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(callback);
  } else {
    window.setTimeout(callback, 0);
  }
}

function scrollActiveFileIntoView() {
  const active = els.fileList.querySelector('.file-row.active');
  if (!active) return;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  active.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
}

function scheduleActiveFileScroll() {
  scheduleFrame(() => scheduleFrame(scrollActiveFileIntoView));
}

function renderSkill(child, path, name, depth, query, entries) {
  const entry = entries.get(path);
  const support = { ...child, files: child.files.filter(file => file.path !== entry.path) };
  const hasSupport = support.files.length || support.children.size;
  const active = state.current?.path === entry.path;
  const supportMatch = query && !child.files.some(file => file.path === entry.path);
  const expanded = supportMatch ? !state.collapsedInFilter.has(path) : state.expandedSkills.has(path);
  const id = 'support-' + encodeURIComponent(path);
  const label = escapeHtml('Supporting files for ' + name);
  return `
    <div class="skill-row" style="padding-left:${depth * 16}px">
      ${hasSupport ? `<button type="button" class="tree-folder-toggle skill-toggle" data-skill-key="${escapeHtml(path)}" aria-expanded="${expanded}" aria-controls="${id}" aria-label="${label}" title="${label}">
        <span class="codicon codicon-chevron-right chevron" aria-hidden="true"></span>
      </button>` : ''}
      <button type="button" class="file-row ${active ? 'active' : ''}" data-path="${escapeHtml(entry.path)}" title="${escapeHtml(entry.path)}" aria-label="Open skill ${escapeHtml(name)}" aria-current="${active}">
        <span class="codicon codicon-sparkle" aria-hidden="true"></span>
        <span class="file-name">${highlightText(name)}</span>
      </button>
    </div>
    ${hasSupport ? `<div id="${id}" class="tree-children" role="group" aria-label="${label}" ${expanded ? '' : 'hidden'}>
      ${renderTreeNode(support, path, depth + 1, query, entries)}
    </div>` : ''}
  `;
}

function renderTreeNode(node, folderPath, depth, query, entries = skillEntries()) {
  const folders = sortedFolders(node);
  const files = sortedFiles(node);
  let html = '';

  for (const [name, child] of folders) {
    const childPath = folderPath ? folderPath + '/' + name : name;
    const expanded = isFolderExpanded(childPath, query);
    const targetId = folderId(childPath);
    const indent = depth * 16;
    const displayName = (depth === 0 && state.sidebarConfig?.folderLabels?.[name]) || name;
    if (entries.has(childPath)) {
      html += renderSkill(child, childPath, displayName, depth, query, entries);
      continue;
    }
    html += `
      <div class="tree-folder">
        <button type="button" class="tree-folder-toggle" data-folder-key="${escapeHtml(childPath)}" aria-expanded="${expanded}" aria-controls="${escapeHtml(targetId)}" style="padding-left:${indent}px">
          <span class="codicon codicon-chevron-right chevron" aria-hidden="true"></span>
          <span class="codicon codicon-symbol-folder" aria-hidden="true"></span>
          <span class="tree-folder-name">${highlightText(displayName)}</span>
        </button>
        <div id="${escapeHtml(targetId)}" class="tree-children" role="group" aria-label="${escapeHtml(displayName)}" ${expanded ? '' : 'hidden'}>
          ${renderTreeNode(child, childPath, depth + 1, query, entries)}
        </div>
      </div>
    `;
  }

  for (const file of files) {
    const isActive = state.current?.path === file.path;
    const fileName = baseName(file.path);
    const indent = depth * 16;
    html += `
      <button type="button" class="file-row ${isActive ? 'active' : ''}" data-path="${escapeHtml(file.path)}" title="${escapeHtml(file.path)}" aria-label="Open ${escapeHtml(file.path)}" aria-current="${isActive ? 'true' : 'false'}" style="padding-left:${indent + 20}px">
        <span class="codicon codicon-symbol-file" aria-hidden="true"></span>
        <span class="file-name">${highlightText(fileName)}</span>
      </button>
    `;
  }

  return html;
}

function renderFileList({ scrollActive = false } = {}) {
  const searched = filteredBySearch();
  const files = visibleFiles();
  const query = currentQuery();

  renderCategoryTabs(searched);
  renderFileCount(files, searched);
  renderSearchState(files, searched);

  const hasExtraRoots = !query && state.activeCategory === 'extra-skills' && state.sidebarConfig?.extraSkillRoots?.length;
  if (!files.length && !hasExtraRoots) {
    els.fileList.innerHTML = emptyListHtml(query);
    return;
  }

  const tree = buildTree(files);
  els.fileList.innerHTML = renderTreeNode(tree, '', 0, query);

  if (scrollActive) scheduleActiveFileScroll();
}

function getDeepLinkPath() {
  const url = new URL(window.location.href);
  const queryPath = url.searchParams.get('path') || url.searchParams.get('file');
  if (queryPath) return queryPath;

  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return '';

  if (hash.includes('=')) {
    const hashParams = new URLSearchParams(hash);
    return hashParams.get('path') || hashParams.get('file') || '';
  }

  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function buildDeepLinkUrl(path) {
  const url = new URL(window.location.href);
  url.search = '';
  url.searchParams.set('path', path);
  url.hash = '';
  return url;
}

function syncDeepLink(path, { replace = false } = {}) {
  const url = buildDeepLinkUrl(path);
  const nextUrl = url.toString();
  if (nextUrl === window.location.href) return;
  const method = replace ? 'replaceState' : 'pushState';
  window.history[method]({ path }, '', nextUrl);
}

function syncEditorEmptyState() {
  const hasFile = Boolean(state.current);
  els.mobileFileName.textContent = hasFile ? baseName(state.current.path) : 'Select a file';
  els.editorHost.classList.toggle('editor-empty', !hasFile);
  els.editorHost.classList.toggle('editor-disabled', !hasFile);
  els.editorHost.dataset.placeholder = hasFile
    ? ''
    : 'Choose a Markdown file to get started.';
  els.editorHost.setAttribute('aria-disabled', String(!hasFile));
}

function setEditorEnabled(enabled) {
  const isEnabled = Boolean(enabled);
  els.copyLink.disabled = !isEnabled;
  els.panelOpen.disabled = !isEnabled;
  if (copyFeedbackTimer && els.currentPath.textContent !== state.current?.path) {
    window.clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = null;
    els.copyLink.querySelector('span').textContent = 'Copy link';
  }

  if (state.editor) {
    state.editor.updateOptions({
      readOnly: !isEnabled || Boolean(state.current?.readOnly),
      domReadOnly: !isEnabled || Boolean(state.current?.readOnly),
    });
  } else {
    els.editorFallback.disabled = !isEnabled;
    els.editorFallback.readOnly = Boolean(state.current?.readOnly);
  }

  syncEditorEmptyState();
  updateSaveStatus();
}

function syncEditorOptionsForViewport() {
  if (!state.editor) return;

  const compact = isMobileSidebar();
  const touchEditor = isTouchEditorMode();

  state.editor.updateOptions({
    fontSize: compact ? 14 : touchEditor ? 16 : 15,
    lineHeight: 24,
    lineNumbersMinChars: compact ? 2 : 3,
    minimap: { enabled: false },
    glyphMargin: false,
    overviewRulerLanes: 0,
    renderLineHighlight: compact ? 'none' : 'line',
    scrollbar: {
      verticalScrollbarSize: compact ? 10 : 12,
      horizontalScrollbarSize: compact ? 10 : 12,
      alwaysConsumeMouseWheel: false,
    },
  });

  scheduleFrame(() => state.editor?.layout());
}

function updateDirtyState() {
  if (!state.current) {
    document.title = 'OpenClaw CMS';
    syncEditorEmptyState();
    updateSaveStatus();
    return;
  }

  const changed = isDirty();
  els.mobileFileName.textContent = baseName(state.current.path) + (changed ? ' *' : '');
  els.currentPath.textContent = `${state.current.path}${changed ? ' *' : ''}`;
  document.title = `${changed ? '* ' : ''}${state.current.path} · OpenClaw CMS`;
  updateSaveStatus();
}

function handleEditorContentChange() {
  updateDirtyState();
  scheduleAutosave();
}

function shouldIgnoreSearchShortcutTarget(target) {
  return Boolean(
    target?.closest?.('input, textarea, select, [contenteditable="true"], .monaco-editor, #editor') ||
    target?.isContentEditable
  );
}

function defineMonacoTheme(monaco) {
  monaco.editor.defineTheme(MONACO_THEME, {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: '6366f1' },
      { token: 'string', foreground: '059669' },
      { token: 'comment', foreground: '9ca3af' },
      { token: 'strong', fontStyle: 'bold', foreground: '111827' },
      { token: 'emphasis', fontStyle: 'italic', foreground: '111827' },
      { token: 'delimiter', foreground: '2563eb' },
    ],
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#111827',
      'editorLineNumber.foreground': '#d1d5db',
      'editorLineNumber.activeForeground': '#6b7280',
      'editorCursor.foreground': '#2563eb',
      'editor.selectionBackground': '#dbeafe',
      'editor.inactiveSelectionBackground': '#e5e7eb',
      'editor.lineHighlightBackground': '#f9fafb',
      'editor.lineHighlightBorder': '#00000000',
      'editorIndentGuide.background1': '#f3f4f6',
      'editorIndentGuide.activeBackground1': '#d1d5db',
      'editorWhitespace.foreground': '#e5e7eb',
      'editorBracketMatch.border': '#93c5fd',
      'editorOverviewRuler.border': '#00000000',
      'editorWidget.border': '#e5e7eb',
      'editorWidget.background': '#ffffff',
      'scrollbarSlider.background': '#d1d5db88',
      'scrollbarSlider.hoverBackground': '#9ca3af88',
      'scrollbarSlider.activeBackground': '#6b728088',
    },
  });
}

function initMonaco() {
  return new Promise((resolve, reject) => {
    if (!window.require) {
      reject(new Error('Monaco loader unavailable.'));
      return;
    }

    window.require.config({
      paths: { vs: '/monaco/vs' },
    });

    window.MonacoEnvironment = {
      globalAPI: true,
    };

    window.require(['vs/editor/editor.main'], (editorMain) => {
      const monaco = window.monaco || editorMain?.m || editorMain;
      if (!monaco?.editor) {
        reject(new Error('Monaco failed to initialize.'));
        return;
      }

      if (!window.monaco) window.monaco = monaco;

      defineMonacoTheme(monaco);
      state.monaco = monaco;
      state.model = monaco.editor.createModel('', 'markdown');
      state.editor = monaco.editor.create(els.editorHost, {
        model: state.model,
        language: 'markdown',
        theme: MONACO_THEME,
        automaticLayout: true,
        scrollBeyondLastLine: false,
        wordWrap: 'on',
        wrappingIndent: 'same',
        tabSize: 2,
        insertSpaces: true,
        padding: { top: 16, bottom: 18 },
        smoothScrolling: true,
        mouseWheelZoom: false,
        minimap: { enabled: false },
        scrollbar: {
          alwaysConsumeMouseWheel: false,
        },
        renderValidationDecorations: 'editable',
        contextmenu: true,
        occurrencesHighlight: 'off',
        selectionHighlight: false,
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        wordBasedSuggestions: 'off',
        inlineSuggest: { enabled: false },
        snippetSuggestions: 'none',
        parameterHints: { enabled: false },
        autoClosingBrackets: 'never',
        autoClosingQuotes: 'never',
        autoClosingComments: 'never',
        autoSurround: 'never',
        autoIndent: 'keep',
        autoIndentOnPaste: false,
        folding: false,
        stickyScroll: { enabled: false },
        matchBrackets: 'never',
        bracketPairColorization: { enabled: false },
        guides: { bracketPairs: false, indentation: false },
      });

      state.editor.onDidChangeModelContent(handleEditorContentChange);
      state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
        saveCurrent({ automatic: false }).catch((error) => setNotice(error.message, 'error'));
      });

      syncEditorOptionsForViewport();
      setEditorEnabled(false);
      updateDirtyState();
      resolve(monaco);
    }, reject);
  });
}

async function loadFiles({ showLoading = false, scrollActive = Boolean(state.current) } = {}) {
  if (showLoading) renderLoadingState();
  els.fileList.setAttribute('aria-busy', 'true');
  try {
    const payload = await api('/api/files');
    state.files = payload.files;
    state.sidebarConfig = payload.sidebar || null;
    renderFileList({ scrollActive });
  } finally {
    els.fileList.removeAttribute('aria-busy');
  }
}

async function openFile(path, options = {}) {
  const { replaceUrl = false, skipUrl = false, preserveNotice = false, requestId = ++state.navigationRequestId } = options;
  const previousPath = state.current?.path;
  const previousContent = getEditorValue();
  state.contentRevision++;
  let payload;
  try {
    payload = await api(`/api/file?path=${encodeURIComponent(path)}`);
  } catch (error) {
    if (requestId !== state.navigationRequestId) return false;
    throw error;
  }
  if (requestId !== state.navigationRequestId) return false;
  if (state.current?.path !== previousPath || getEditorValue() !== previousContent || state.saving) {
    setNotice('You made edits while the next file was loading. Your edits are still open. Try opening the file again.', 'error');
    return false;
  }
  clearAutosaveTimer();
  state.autosaveError = '';
  state.saveConflict = false;
  if (state.saveToastTimer) {
    window.clearTimeout(state.saveToastTimer);
    state.saveToastTimer = null;
    els.saveStatus.textContent = '';
    els.saveStatus.classList.remove('saved');
  }
  if (!preserveNotice) setNotice('');
  const panelMode = state.current ? state.panelMode : (isMobileSidebar() ? null : 'details');
  state.current = payload.file;
  state.original = payload.content;
  state.baseHash = payload.hash;
  state.lastExternalChangeHash = '';
  state.lastAutoRefreshError = '';
  setEditorValue(payload.content);
  setEditorEnabled(true);
  expandFoldersForPath(payload.file.path);
  els.currentPath.textContent = payload.file.path;
  els.meta.textContent = `${formatTokenCount(payload.file.tokens)} · modified ${new Date(payload.file.mtime).toLocaleString('en-US')}`;
  setPanel(panelMode);

  syncDeepLink(payload.file.path, { replace: replaceUrl || skipUrl });

  updateDirtyState();
  renderFileList({ scrollActive: true });

  if (isMobileSidebar()) {
    setSidebarOpen(false, { returnFocus: false });
    document.activeElement?.blur?.();
  }
  return true;
}

async function openFileGuarded(path, options = {}) {
  const requestId = ++state.navigationRequestId;
  state.contentRevision++;
  const actionLabel = path === state.current?.path ? 'reopening this file' : 'opening another file';
  const canLeave = await saveBeforeNavigation(actionLabel);
  if (!canLeave || requestId !== state.navigationRequestId) return false;
  return openFile(path, { ...options, requestId });
}

async function showPreview() {
  if (state.panelMode !== 'preview' || !isMarkdown(state.current) || document.hidden) return;
  const content = getEditorValue();
  if (state.lastPreviewContent === content) return;
  state.lastPreviewContent = content;
  state.panelRequest?.abort();
  state.panelRequest = new AbortController();
  const { signal } = state.panelRequest;
  try {
    const payload = await api('/api/preview', {
      method: 'POST', signal, body: JSON.stringify({ content }),
    });
    if (!signal.aborted) els.preview.innerHTML = payload.html;
  } catch (error) {
    if (signal.aborted) return;
    state.lastPreviewContent = null;
    els.preview.textContent = 'Preview failed: ' + error.message;
  }
}

async function checkCurrentFileForChanges() {
  if (!state.current || state.diskRefreshInFlight || state.saving) return;
  const currentPath = state.current.path;
  const revision = state.contentRevision;
  const baseHash = state.baseHash;
  state.diskRefreshInFlight = true;

  try {
    const payload = await api(`/api/file?path=${encodeURIComponent(currentPath)}`);
    if (!state.current || state.current.path !== currentPath || state.saving || state.contentRevision !== revision || state.baseHash !== baseHash) return;

    state.lastAutoRefreshError = '';
    if (payload.hash === state.baseHash) {
      state.lastExternalChangeHash = '';
      return;
    }

    if (isDirty()) {
      state.saveConflict = true;
      clearAutosaveTimer();
      if (state.lastExternalChangeHash !== payload.hash) {
        state.lastExternalChangeHash = payload.hash;
        setNotice('The file changed on disk while you had unsaved edits. Autosave paused. Copy any edits you want to keep before reopening the file.', 'error');
      }
      return;
    }

    state.current = payload.file;
    state.saveConflict = false;
    state.original = payload.content;
    state.baseHash = payload.hash;
    state.lastExternalChangeHash = '';
    setEditorValue(payload.content);
    els.currentPath.textContent = payload.file.path;
    els.meta.textContent = `${formatTokenCount(payload.file.tokens)} · modified ${new Date(payload.file.mtime).toLocaleString('en-US')}`;
    updateDirtyState();
    renderFileList({ scrollActive: false });
    if (state.panelMode === 'details') renderDetails();
    setNotice('File reloaded from disk.', 'ok');
  } catch (error) {
    if (!state.current || state.current.path !== currentPath || state.saving || state.contentRevision !== revision || state.baseHash !== baseHash) return;
    if (state.lastAutoRefreshError !== error.message) {
      state.lastAutoRefreshError = error.message;
      setNotice(`Could not check for changes: ${error.message}`, 'error');
    }
  } finally {
    state.diskRefreshInFlight = false;
  }
}

async function refreshCurrentFile() {
  if (!state.current || document.hidden) return;
  await checkCurrentFileForChanges();
  if (state.panelMode === 'preview') await showPreview();
}

let copyFeedbackTimer;
async function copyDeepLink() {
  if (!state.current) return;
  const url = buildDeepLinkUrl(state.current.path).toString();
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(url);
    if (url !== buildDeepLinkUrl(state.current.path).toString()) return;
    const label = els.copyLink.querySelector('span');
    label.textContent = 'Copied';
    window.clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = window.setTimeout(() => { label.textContent = 'Copy link'; }, 1800);
  } catch {
    setNotice(`Direct link:\n${url}`);
  }
}

async function saveCurrent(options = {}) {
  if (state.saving) return state.savePromise || false;
  state.savePromise = performSaveCurrent(options);
  return state.savePromise;
}

async function performSaveCurrent({ automatic = true } = {}) {
  if (!state.current) return true;
  clearAutosaveTimer();
  if (!isDirty()) {
    state.autosaveError = '';
    updateSaveStatus();
    return true;
  }

  const hadAutosaveError = Boolean(state.autosaveError);
  let retryDelay = 0;
  state.saving = true;
  state.contentRevision++;
  state.autosaveError = '';
  updateSaveStatus();

  if (!automatic) setNotice('Saving…');

  const savedPath = state.current.path;
  const nextContent = getEditorValue();

  try {
    const payload = await api('/api/save', {
      method: 'POST',
      body: JSON.stringify({ path: savedPath, content: nextContent, baseHash: state.baseHash }),
    });

    if (!state.current || state.current.path !== savedPath) return true;

    state.original = nextContent;
    state.saveConflict = false;
    state.baseHash = payload.hash || state.baseHash;
    if (automatic) {
      if (hadAutosaveError) setNotice('');
      updateSaveStatus(true);
    }
    state.lastExternalChangeHash = '';

    try {
      await loadFiles({ scrollActive: false });
      const refreshed = state.files.find((file) => file.path === savedPath);
      if (refreshed) state.current = { ...refreshed, tokens: payload.tokens ?? state.current.tokens };
      if (state.current?.path === savedPath) {
        const tokens = payload.tokens ?? state.current.tokens;
        els.currentPath.textContent = state.current.path;
        els.meta.textContent = `${formatTokenCount(tokens)} · modified ${new Date(state.current.mtime).toLocaleString('en-US')}`;
      }
    } catch (metadataError) {
      console.warn('Could not refresh metadata after saving:', metadataError);
    }

    if (state.panelMode === 'details') renderDetails();
    if (state.panelMode === 'preview') showPreview();

    if (!automatic) setNotice(payload.message, 'ok');
    return true;
  } catch (error) {
    state.autosaveError = error.message;
    if (Number(error.status) === 409) state.saveConflict = true;
    if (shouldRetrySave(error)) retryDelay = AUTOSAVE_RETRY_MS;
    setNotice(`${automatic ? 'Autosave' : 'Save'} failed: ${error.message}`, 'error');
    return false;
  } finally {
    state.saving = false;
    state.savePromise = null;
    setEditorEnabled(Boolean(state.current));
    updateDirtyState();
    if (state.current && isDirty()) {
      if (retryDelay) {
        scheduleAutosave({ delay: retryDelay });
      } else if (!state.autosaveError) {
        scheduleAutosave();
      }
    }
  }
}

function clearSearch({ focus = true } = {}) {
  if (!els.filter.value) return;
  els.filter.value = '';
  state.collapsedInFilter.clear();
  state.activeCategory = 'all';
  renderFileList({ scrollActive: false });
  if (focus) els.filter.focus({ preventScroll: true });
}

function isSaveShortcut(event) {
  const key = String(event.key || '').toLowerCase();
  const code = String(event.code || '').toLowerCase();
  return (event.metaKey || event.ctrlKey) && (key === 's' || code === 'keys');
}

function handleGlobalKeydown(event) {
  const rawKey = String(event.key || '');
  if (
    rawKey === '/' && !els.panelDrawer.open &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !shouldIgnoreSearchShortcutTarget(event.target)
  ) {
    event.preventDefault();
    if (isMobileSidebar()) setSidebarOpen(true, { returnFocus: false });
    focusDrawerSearch();
    return;
  }

  if (!isSaveShortcut(event)) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();

  if (!state.current) {
    setNotice('Open a Markdown file before saving.', 'error');
    return;
  }

  saveCurrent({ automatic: false }).catch((error) => setNotice(error.message, 'error'));
}

els.fileList.addEventListener('click', (event) => {
  if (event.target.closest('[data-clear-search]')) {
    clearSearch();
    return;
  }

  const toggle = event.target.closest('[data-skill-key], [data-folder-key]');
  if (toggle) {
    const key = toggle.dataset.skillKey || toggle.dataset.folderKey;
    const expanded = toggle.getAttribute('aria-expanded') !== 'true';
    const filtered = currentQuery() || state.activeCategory !== 'all';
    if (filtered) {
      if (expanded) state.collapsedInFilter.delete(key);
      else state.collapsedInFilter.add(key);
    }
    if (toggle.dataset.skillKey || !filtered) {
      const open = toggle.dataset.skillKey ? state.expandedSkills : state.expandedSections;
      if (expanded) open.add(key);
      else open.delete(key);
    }
    toggle.setAttribute('aria-expanded', String(expanded));
    document.getElementById(toggle.getAttribute('aria-controls')).hidden = !expanded;
    return;
  }

  const button = event.target.closest('[data-path]');
  if (button) openFileGuarded(button.dataset.path).catch((error) => setNotice(error.message, 'error'));
});

els.categoryTabs.addEventListener('toggle', (event) => {
  const details = event.target.closest('[data-chip-group]');
  if (!details) return;
  const key = details.dataset.chipGroup;
  if (details.open) {
    state.expandedChipGroups.add(key);
  } else {
    state.expandedChipGroups.delete(key);
  }
}, true);

els.categoryTabs.addEventListener('click', (event) => {
  const button = event.target.closest('[data-category]');
  if (!button) return;
  state.collapsedInFilter.clear();
  state.activeCategory = button.dataset.category;
  renderFileList({ scrollActive: false });
  els.categoryTabs.querySelector('[aria-pressed="true"]')?.focus();
});

els.filter.addEventListener('input', () => {
  state.collapsedInFilter.clear();
  state.activeCategory = 'all';
  renderFileList({ scrollActive: false });
});

els.sidebarToggle.addEventListener('click', () => setSidebarOpen(!state.sidebarOpen));
els.sidebarClose.addEventListener('click', () => setSidebarOpen(false));
els.sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
els.clearFilter.addEventListener('click', () => clearSearch());
els.copyLink.addEventListener('click', () => copyDeepLink().catch((error) => setNotice(error.message, 'error')));
els.panelOpen.addEventListener('click', () => {
  setPanel('details');
  if (isMobileSidebar()) {
    els.panelDrawer.append(els.panel);
    els.panelDrawer.showModal();
  }
  els.detailsToggle.focus({ preventScroll: true });
});
els.panelDrawer.addEventListener('cancel', (event) => {
  event.preventDefault();
  closePanel();
});
els.panelDrawer.addEventListener('click', (event) => {
  if (event.target === els.panelDrawer) closePanel();
});
for (const [mode, button] of [['details', els.detailsToggle], ['preview', els.previewToggle]]) {
  button.addEventListener('click', () => {
    if (state.panelMode !== mode) setPanel(mode);
  });
  button.addEventListener('keydown', (event) => {
    if (els.previewToggle.hidden) return;
    let target;
    if (event.key === 'Home') target = els.detailsToggle;
    else if (event.key === 'End') target = els.previewToggle;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      target = button === els.detailsToggle ? els.previewToggle : els.detailsToggle;
    } else return;
    event.preventDefault();
    target.focus();
  });
}
els.panelClose.addEventListener('click', closePanel);
els.panelResize.addEventListener('keydown', handleResizeKey);
els.panelResize.addEventListener('pointerdown', (event) => {
  if (event.button === 0) els.panelResize.setPointerCapture(event.pointerId);
});
els.panelResize.addEventListener('pointermove', (event) => {
  if (!els.panelResize.hasPointerCapture(event.pointerId)) return;
  const box = els.panel.parentElement.getBoundingClientRect();
  resizePanel(100 * (box.right - event.clientX) / box.width);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.panelMode && !els.panelDrawer.open && !state.sidebarOpen && !event.defaultPrevented && !shouldIgnoreSearchShortcutTarget(event.target)) {
    event.preventDefault();
    closePanel();
  }
});
els.editorFallback.addEventListener('input', handleEditorContentChange);
els.editorHost.addEventListener('-monaco-gesturechange', handleEditorGestureChange, { capture: true });
els.editorHost.addEventListener('-monaco-gesturetap', handleEditorGestureTap, { capture: true });

document.addEventListener('keydown', handleDrawerKeydown);
window.addEventListener('keydown', handleGlobalKeydown, { capture: true });
window.addEventListener('resize', syncEditorOptionsForViewport);

if (MOBILE_SIDEBAR_MEDIA) {
  let desktopPanelMode = 'details';
  const handleSidebarMediaChange = () => {
    if (state.current) {
      if (isMobileSidebar()) {
        desktopPanelMode = state.panelMode;
        if (state.panelMode) closePanel();
      } else {
        if (els.panelDrawer.open) closePanel();
        setPanel(desktopPanelMode);
      }
    }
    syncSidebarMode();
    syncEditorOptionsForViewport();
  };
  if (typeof MOBILE_SIDEBAR_MEDIA.addEventListener === 'function') {
    MOBILE_SIDEBAR_MEDIA.addEventListener('change', handleSidebarMediaChange);
  } else if (typeof MOBILE_SIDEBAR_MEDIA.addListener === 'function') {
    MOBILE_SIDEBAR_MEDIA.addListener(handleSidebarMediaChange);
  }
}

window.addEventListener('popstate', () => {
  const path = getDeepLinkPath();
  if (path && path !== state.current?.path) {
    openFileGuarded(path, { skipUrl: true }).then((opened) => {
      if (!opened && state.current?.path) syncDeepLink(state.current.path, { replace: true });
    }).catch((error) => {
      setNotice(error.message, 'error');
      if (state.current?.path) syncDeepLink(state.current.path, { replace: true });
    });
  }
});

window.addEventListener('beforeunload', (event) => {
  if (!hasPendingSave()) return;
  event.preventDefault();
  event.returnValue = '';
});

async function init() {
  syncSidebarMode();
  syncEditorEmptyState();

  await initMonaco();
  window.setInterval(refreshCurrentFile, REFRESH_INTERVAL_MS);

  try {
    await loadFiles({ showLoading: true, scrollActive: false });
  } catch (error) {
    renderLoadErrorState();
    throw error;
  }

  const deepLinkPath = getDeepLinkPath();
  if (!deepLinkPath) {
    if (isMobileSidebar()) setSidebarOpen(true, { returnFocus: false });
    return;
  }

  const exists = state.files.some((file) => file.path === deepLinkPath);
  if (!exists) {
    setNotice(`Cannot open this link. The file may not be available in the CMS:\n${deepLinkPath}`, 'error');
    return;
  }

  await openFile(deepLinkPath, { replaceUrl: true });
}

init().catch((error) => setNotice(error.message, 'error'));
