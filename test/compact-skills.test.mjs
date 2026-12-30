import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { matchesSearch } from '../public/search.js';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const functions = ['escapeHtml', 'baseName', 'folderName', 'skillEntries', 'buildTree', 'sortedFolders',
  'sortedFiles', 'folderId', 'isFolderExpanded', 'expandFoldersForPath', 'searchHighlightTokens',
  'highlightText', 'renderSkill', 'renderTreeNode'].map(name => {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n');

function render(paths, { query = '', current, category = 'all', collapsed = [] } = {}) {
  const state = {
    files: paths.map(path => ({ path })), current: current && { path: current },
    expandedSections: new Set(), expandedSkills: new Set(), activeCategory: category,
    collapsedInFilter: new Set(),
    sidebarConfig: { rootKinds: { work: 'workspace', extra: 'skill', docs: 'context' } },
  };
  const ui = vm.createContext({ state, currentQuery: () => query });
  vm.runInContext(functions, ui);
  ui.expandFoldersForPath(current);
  for (const key of collapsed) {
    state.expandedSections.delete(key);
    state.expandedSkills.delete(key);
    state.collapsedInFilter.add(key);
  }
  const tree = ui.buildTree(state.files.filter(file => matchesSearch(file, query)));
  return ui.renderTreeNode(tree, '', 0, query);
}

const skill = 'work/skills/report/SKILL.md';
const support = 'work/skills/report/docs/examples/needle.md';

test('workspace and extra skill entries are direct file buttons, not folders', () => {
  const html = render([skill, 'extra/solo/SKILL.md', 'docs/normal/SKILL.md', 'work/skills/plain/file.md']);
  assert.equal(html.match(/codicon-sparkle/g).length, 2);
  assert.doesNotMatch(html, /data-skill-key|data-folder-key="work\/skills\/report"/);
  assert.match(html, /data-folder-key="docs\/normal"/);
  assert.match(html, /data-folder-key="work\/skills\/plain"/);
  assert.equal(html.match(/data-path=/g).length, 4);
});

test('selecting the manifest keeps support collapsed; nested deep links reveal it', () => {
  const html = render([skill, support], { current: skill });
  assert.match(html, /data-skill-key="work\/skills\/report" aria-expanded="false"/);
  assert.match(html, /class="file-row active" data-path="work\/skills\/report\/SKILL.md"/);
  assert.equal(html.match(/data-path=/g).length, 2);
  assert.match(render([skill, support], { current: support }), /data-skill-key="work\/skills\/report" aria-expanded="true"/);
});

test('support-only search reveals the matching branch without exposing unrelated siblings', () => {
  const html = render([skill, support, 'work/skills/report/other.md'], { query: 'needle' });
  assert.match(html, /data-skill-key="work\/skills\/report" aria-expanded="true"/);
  assert.match(html, /needle.md/);
  assert.doesNotMatch(html, /other.md/);
  assert.doesNotMatch(render([support]), /codicon-sparkle/);
});

test('folders can collapse around an open document in the tree and in categories', () => {
  for (const category of ['all', 'work']) {
    const html = render([skill, support], {
      current: support, category, collapsed: ['work/skills', 'work/skills/report/docs'],
    });
    assert.match(html, /data-folder-key="work\/skills" aria-expanded="false"/);
    assert.match(html, /data-folder-key="work\/skills\/report\/docs" aria-expanded="false"/);
    assert.match(html, /data-folder-key="work" aria-expanded="true"/);
  }
});

test('search results respect closed folders and skill support on redraw', () => {
  const html = render([skill, support], { query: 'needle', collapsed: ['work', 'work/skills/report'] });
  assert.match(html, /data-folder-key="work" aria-expanded="false"/);
  assert.match(html, /data-skill-key="work\/skills\/report" aria-expanded="false"/);
});

test('sibling folders with punctuation have distinct controls', () => {
  const html = render(['work/a-b/a.md', 'work/a.b/b.md']);
  const ids = [...html.matchAll(/aria-controls="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, 3);
});
