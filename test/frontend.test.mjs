import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const names = ['isDirty', 'clearAutosaveTimer', 'hasPendingSave', 'scheduleAutosave', 'shouldRetrySave', 'flushPendingSave', 'saveBeforeNavigation', 'openFile', 'openFileGuarded', 'checkCurrentFileForChanges', 'saveCurrent', 'performSaveCurrent'];
const functions = names.map(name => {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, 'm'));
  assert.ok(match, name);
  return match[0];
}).join('\n');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function payload(path = 'root/A.md', content = 'disk', hash = content) {
  return { file: { path, mtime: '2026-01-01T00:00:00Z', tokens: 1 }, content, hash };
}
function harness() {
  let value = 'original';
  const requests = [], notices = [], links = [], confirmations = [], timers = new Map();
  let timerId = 0;
  const context = vm.createContext({
    console, AUTOSAVE_DEBOUNCE_MS: 1200, AUTOSAVE_RETRY_MS: 5000,
    getEditorValue: () => value, setEditorValue: next => { value = next; },
    api: (url, options) => { const pending = deferred(); requests.push({ url, options, ...pending }); return pending.promise; },
    window: {
      confirm: text => { confirmations.push(text); return context.confirmResult; },
      setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
      clearTimeout: id => timers.delete(id),
    },
    confirmResult: false,
    setNotice: (...args) => notices.push(args), syncDeepLink: (...args) => links.push(args),
    focusEditor() {}, updateSaveStatus() {}, setEditorEnabled() {}, expandFoldersForPath() {},
    formatTokenCount: () => '1', setPanel() {}, updateDirtyState() {},
    renderFileList() {}, isMobileSidebar: () => false,
    loadFiles: async () => {}, els: { currentPath: {}, meta: {} },
  });
  vm.runInContext('"use strict";\n' + source.match(/^const state = \{[^]*?^};/m)[0] + '\nglobalThis.state = state;\n' + functions, context);
  Object.assign(context.state, { current: payload().file, original: value, baseHash: 'h0' });
  return { context, state: context.state, requests, notices, links, confirmations, timers,
    get value() { return value; }, set value(next) { value = next; } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

function panelHarness() {
  const h = harness();
  const node = () => ({ setAttribute() {}, removeAttribute() {}, replaceChildren() { this.innerHTML = ''; } });
  Object.assign(h.context, { AbortController, document: { hidden: false } });
  for (const id of ['panel', 'panelTitle', 'panelResize', 'panelBody', 'detailsToggle', 'previewToggle', 'details', 'preview', 'fileName', 'fileInfo', 'githubLink']) {
    h.context.els[id] = node();
  }
  h.state.current.size = 10;
  for (const name of ['isMarkdown', 'escapeHtml', 'baseName', 'folderName', 'renderDetails', 'loadGithubLink', 'setPanel', 'showPreview', 'refreshCurrentFile']) {
    const fn = source.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'));
    vm.runInContext(fn[0], h.context);
  }
  return h;
}

test('the first document opens Details without requesting a Markdown preview', async () => {
  const { context, requests, state } = panelHarness();
  state.current = null;
  const opening = context.openFile('root/notes.md');
  const result = payload('root/notes.md');
  result.file.size = 4;
  requests[0].resolve(result);
  assert.equal(await opening, true);
  assert.equal(state.panelMode, 'details');
  assert.equal(context.els.panel.hidden, false);
  assert.equal(context.els.details.hidden, false);
  assert.equal(context.els.preview.hidden, true);
  assert.equal(context.els.detailsToggle.tabIndex, 0);
  assert.equal(context.els.previewToggle.tabIndex, -1);
  assert.deepEqual(requests.map(r => r.url.split('?')[0]), ['/api/file', '/api/github']);
});

test('mobile opens the document without fetching panel data', async () => {
  const { context, requests, state } = panelHarness();
  state.current = null;
  context.isMobileSidebar = () => true;
  context.setSidebarOpen = () => {};
  const opening = context.openFile('root/notes.md');
  requests[0].resolve(payload('root/notes.md'));
  assert.equal(await opening, true);
  assert.equal(context.els.panel.hidden, true);
  assert.equal(requests.length, 1);
});

test('opening, saving and reloading from disk do not render a closed panel', async () => {
  const { context, requests, state } = panelHarness();
  const opening = context.openFile('root/B.md');
  requests[0].resolve(payload('root/B.md'));
  assert.equal(await opening, true);
  assert.equal(context.els.panel.hidden, true);
  context.setEditorValue('updated');
  const saving = context.saveCurrent();
  requests[1].resolve({ hash: 'changed' });
  assert.equal(await saving, true);
  const refresh = context.refreshCurrentFile();
  requests[2].resolve(payload('root/B.md', 'external'));
  await refresh;
  assert.equal(state.original, 'external');
  assert.deepEqual(requests.map(r => r.url.split('?')[0]), ['/api/file', '/api/save', '/api/file']);
});

test('switching or closing cancels pending requests and discards late results', async () => {
  const { context, requests } = panelHarness();
  context.setPanel('preview');
  await context.showPreview();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/preview');
  context.setPanel('details');
  assert.equal(requests[0].options.signal.aborted, true);
  context.setPanel(null);
  assert.equal(requests[1].options.signal.aborted, true);
  requests[0].resolve({ html: '<h1>Stale</h1>' });
  requests[1].resolve({ url: 'https://github.com/demo/repo' });
  await tick();
  assert.equal(context.els.preview.innerHTML, '');
  assert.equal(context.els.githubLink.hidden, true);
});

test('Details accepts other file types without offering Markdown preview', async () => {
  const { context, state, requests } = panelHarness();
  state.current.path = 'root/<img>/file.txt';
  context.setPanel('preview');
  assert.equal(context.els.previewToggle.hidden, true);
  assert.equal(context.els.details.hidden, false);
  assert.match(context.els.fileInfo.innerHTML, /TXT/);
  assert.match(context.els.fileInfo.innerHTML, /&lt;img&gt;/);
  await context.showPreview();
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^\/api\/github\?/);
});

test('navigation preserves edits entered while the file request is pending', async () => {
  const h = harness();
  const opening = h.context.openFileGuarded('root/B.md');
  await tick();
  h.value = 'new unsaved edit';
  h.context.scheduleAutosave();
  h.requests[0].resolve(payload('root/B.md', 'B'));
  assert.equal(await opening, false);
  assert.equal(h.value, 'new unsaved edit');
  assert.equal(h.state.current.path, 'root/A.md');
  assert.equal(h.timers.size, 1);
  assert.equal(h.links.length, 0);
});

test('latest navigation wins even when file responses arrive out of order', async () => {
  const h = harness();
  const first = h.context.openFileGuarded('root/B.md');
  await tick();
  const second = h.context.openFileGuarded('root/C.md');
  await tick();
  h.requests[1].resolve(payload('root/C.md', 'C'));
  assert.equal(await second, true);
  h.requests[0].resolve(payload('root/B.md', 'B'));
  assert.equal(await first, false);
  assert.equal(h.value, 'C');
  assert.equal(h.state.current.path, 'root/C.md');
  assert.deepEqual(h.links.map(link => link[0]), ['root/C.md']);
});

test('latest navigation also wins while earlier save guards are pending', async () => {
  const h = harness();
  const firstGuard = deferred(), secondGuard = deferred();
  let calls = 0;
  h.context.saveBeforeNavigation = () => (++calls === 1 ? firstGuard.promise : secondGuard.promise);
  const first = h.context.openFileGuarded('root/B.md');
  const second = h.context.openFileGuarded('root/C.md');
  secondGuard.resolve(true);
  await tick();
  h.requests[0].resolve(payload('root/C.md', 'C'));
  assert.equal(await second, true);
  firstGuard.resolve(true);
  assert.equal(await first, false);
  assert.equal(h.requests.length, 1);
  assert.equal(h.value, 'C');
});

test('failed latest navigation preserves editor; an obsolete error is ignored', async () => {
  const h = harness();
  const first = h.context.openFile('root/B.md');
  const second = h.context.openFile('root/C.md');
  h.requests[1].reject(new Error('offline'));
  await assert.rejects(second, /offline/);
  h.requests[0].reject(new Error('obsolete'));
  assert.equal(await first, false);
  assert.equal(h.value, 'original');
  assert.equal(h.links.length, 0);
});

test('a refresh started before a save cannot roll back the saved editor and hash', async () => {
  const h = harness();
  const refresh = h.context.checkCurrentFileForChanges();
  h.value = 'saved edit';
  const saving = h.context.saveCurrent();
  h.requests[1].resolve({ hash: 'h1', tokens: 1, message: 'Saved' });
  assert.equal(await saving, true);
  h.requests[0].resolve(payload('root/A.md', 'original', 'h0'));
  await refresh;
  assert.equal(h.value, 'saved edit');
  assert.equal(h.state.original, 'saved edit');
  assert.equal(h.state.baseHash, 'h1');
  assert.equal(h.state.diskRefreshInFlight, false);
});

test('a pending refresh cannot replace content while save is in flight', async () => {
  const h = harness();
  const refresh = h.context.checkCurrentFileForChanges();
  h.value = 'saved edit';
  const saving = h.context.saveCurrent();
  h.requests[0].resolve(payload('root/A.md', 'external', 'hx'));
  await refresh;
  assert.equal(h.value, 'saved edit');
  assert.equal(h.state.saveConflict, false);
  h.requests[1].resolve({ hash: 'h1' });
  await saving;
});

test('read-only flush returns cleanly in strict mode without writing', async () => {
  const h = harness();
  h.state.current.readOnly = true;
  assert.equal(await h.context.flushPendingSave(), true);
  assert.equal(h.requests.length, 0);
});

async function makeConflict(h) {
  h.value = 'my draft';
  const saving = h.context.saveCurrent();
  h.requests[0].reject(Object.assign(new Error('Conflict'), { status: 409 }));
  assert.equal(await saving, false);
  assert.equal(h.state.saveConflict, true);
}

test('cancelled conflict recovery preserves edits and does not load or resave', async () => {
  const h = harness();
  await makeConflict(h);
  assert.equal(await h.context.openFileGuarded('root/A.md'), false);
  assert.equal(h.confirmations.length, 1);
  assert.match(h.confirmations[0], /Discard unsaved changes/);
  assert.equal(h.value, 'my draft');
  assert.equal(h.requests.length, 1);
  h.context.scheduleAutosave();
  assert.equal(h.timers.size, 0);
});

test('confirmed conflict recovery discards only after a successful reload', async () => {
  const h = harness();
  await makeConflict(h);
  h.context.confirmResult = true;
  const opening = h.context.openFileGuarded('root/A.md');
  await tick();
  assert.equal(h.value, 'my draft');
  h.requests[1].resolve(payload('root/A.md', 'external edit', 'h2'));
  assert.equal(await opening, true);
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.value, 'external edit');
  assert.equal(h.state.baseHash, 'h2');
  assert.equal(h.state.saveConflict, false);
});

test('failed reload after confirmation still preserves the conflicted draft', async () => {
  const h = harness();
  await makeConflict(h);
  h.context.confirmResult = true;
  const opening = h.context.openFileGuarded('root/A.md');
  await tick();
  h.requests[1].reject(new Error('offline'));
  await assert.rejects(opening, /offline/);
  assert.equal(h.value, 'my draft');
  assert.equal(h.state.saveConflict, true);
});

test('edits made after discard confirmation are not discarded by the pending reload', async () => {
  const h = harness();
  await makeConflict(h);
  h.context.confirmResult = true;
  const opening = h.context.openFileGuarded('root/A.md');
  await tick();
  h.value = 'additional draft';
  h.requests[1].resolve(payload('root/A.md', 'external edit', 'h2'));
  assert.equal(await opening, false);
  assert.equal(h.value, 'additional draft');
  assert.equal(h.state.saveConflict, true);
});

test('external-change detection pauses autosave and enables confirmed recovery', async () => {
  const h = harness();
  h.value = 'draft';
  h.context.scheduleAutosave();
  assert.equal(h.timers.size, 1);
  const refresh = h.context.checkCurrentFileForChanges();
  h.requests[0].resolve(payload('root/A.md', 'external edit', 'h2'));
  await refresh;
  assert.equal(h.state.saveConflict, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.value, 'draft');
  h.context.scheduleAutosave();
  assert.equal(h.timers.size, 0);
  assert.equal(await h.context.openFileGuarded('root/A.md'), false);
  assert.equal(h.confirmations.length, 1);
});

test('history navigation repairs its URL without adding a history entry', async () => {
  const h = harness();
  const opening = h.context.openFileGuarded('root/B.md', { skipUrl: true });
  await tick();
  h.requests[0].resolve(payload('root/B.md', 'B'));
  assert.equal(await opening, true);
  assert.equal(h.links[0][0], 'root/B.md');
  assert.equal(h.links[0][1].replace, true);
});

test('a conflict first discovered by the navigation save offers recovery immediately', async () => {
  const h = harness();
  h.value = 'my draft';
  h.context.confirmResult = true;
  const opening = h.context.openFileGuarded('root/A.md');
  h.requests[0].reject(Object.assign(new Error('Conflict'), { status: 409 }));
  await tick();
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.value, 'my draft');
  h.requests[1].resolve(payload('root/A.md', 'external edit', 'h2'));
  assert.equal(await opening, true);
  assert.equal(h.value, 'external edit');
});
