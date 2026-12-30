import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { normalizeConfig } from '../src/config.js';
import { createFileStore } from '../src/files.js';

const auth = { mode: 'external' };
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'cms-groups-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
async function put(dir, relative) {
  const file = path.join(dir, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '# Fixture');
}
const chips = data => data.sidebar.groups.flatMap(g => g.chips || []);

test('workspace groups follow SOUL.md presence and update without a restart', async t => {
  const dir = await fixture(t);
  await put(dir, 'person/SOUL.md');
  await put(dir, 'worker/AGENTS.md');
  const config = normalizeConfig({ auth, autoDiscover: false, roots: [
    { id: 'person', path: path.join(dir, 'person'), kind: 'workspace' },
    { id: 'worker', path: path.join(dir, 'worker'), kind: 'workspace' }
  ] }, {}, dir);
  const store = createFileStore(config);
  let data = await store.list();
  assert.deepEqual(data.sidebar.groups.find(g => g.header === 'Personal agents').chips.map(c => c.key), ['person']);
  assert.deepEqual(data.sidebar.groups.find(g => g.header === 'Sub-agents').chips.map(c => c.key), ['worker']);
  await put(dir, 'worker/SOUL.md');
  data = await store.list();
  assert.equal(data.sidebar.groups.some(g => g.header === 'Sub-agents'), false);
  assert.equal(data.sidebar.groups.find(g => g.header === 'Personal agents').chips.length, 2);
});

test('SOUL symlinks do not classify an agent as personal; explicit types override', async t => {
  const dir = await fixture(t);
  await put(dir, 'person/SOUL.md');
  await put(dir, 'worker/AGENTS.md');
  await fs.symlink(path.join(dir, 'person/SOUL.md'), path.join(dir, 'worker/SOUL.md'));
  const root = { id: 'worker', path: path.join(dir, 'worker'), kind: 'workspace' };
  let store = createFileStore(normalizeConfig({ auth, autoDiscover: false, roots: [root] }, {}, dir));
  assert.ok((await store.list()).sidebar.groups.some(g => g.header === 'Sub-agents'));
  store = createFileStore(normalizeConfig({ auth, autoDiscover: false, roots: [{ ...root, agentType: 'personal' }, { id: 'person', path: path.join(dir, 'person'), kind: 'workspace', agentType: 'sub-agent' }] }, {}, dir));
  const data = await store.list();
  assert.equal(data.sidebar.groups.find(g => g.header === 'Personal agents').chips[0].key, 'worker');
  assert.equal(data.sidebar.groups.find(g => g.header === 'Sub-agents').chips[0].key, 'person');
  assert.throws(() => normalizeConfig({ auth, roots: [{ ...root, agentType: 'other' }] }, {}, dir));
});

test('one extra-skills chip groups several folders while preserving virtual file paths', async t => {
  const dir = await fixture(t);
  await put(dir, 'z-first/one/SKILL.md');
  await put(dir, 'a-second/two/SKILL.md');
  const dirs = ['z-first', 'a-second'].map(p => path.join(dir, p));
  const config = normalizeConfig({ auth }, { skills: { load: { extraDirs: dirs } } }, dir);
  const store = createFileStore(config);
  const data = await store.list();
  assert.equal(data.sidebar.groups.find(g => g.key === 'all').label, 'All');
  assert.ok(data.sidebar.groups.some(g => g.header === 'Shared context'));
  const extraChips = chips(data).filter(c => c.key.startsWith('extra-skills'));
  assert.deepEqual(extraChips, [{ key: 'extra-skills', label: 'Extra skills' }]);
  assert.deepEqual(data.sidebar.extraSkillRoots, ['extra-skills-1', 'extra-skills-2']);
  const display = value => value.startsWith(os.homedir() + path.sep) ? '~/' + path.relative(os.homedir(), value).split(path.sep).join('/') : value;
  assert.equal(data.sidebar.folderLabels['extra-skills-1'], display(dirs[0]));
  assert.equal(data.sidebar.folderLabels['extra-skills-2'], display(dirs[1]));
  assert.deepEqual(data.files.map(f => f.path), ['extra-skills-1/one/SKILL.md', 'extra-skills-2/two/SKILL.md']);
  assert.ok(data.files.every(f => f.category === 'extra-skills'));
  assert.equal((await store.read('extra-skills-2/two/SKILL.md')).content, '# Fixture');
});

test('extra-skills chip is absent without configured directories and retained for empty directories', async t => {
  const dir = await fixture(t);
  for (const hostConfig of [{}, { skills: { load: { extraDirs: [] } } }]) {
    const data = await createFileStore(normalizeConfig({ auth }, hostConfig, dir)).list();
    assert.equal(chips(data).some(c => c.key === 'extra-skills'), false);
  }
  const data = await createFileStore(normalizeConfig({ auth }, { skills: { load: { extraDirs: [path.join(dir, 'missing')] } } }, dir)).list();
  assert.equal(chips(data).filter(c => c.key === 'extra-skills').length, 1);
  assert.equal(data.files.length, 0);
  assert.deepEqual(data.sidebar.extraSkillRoots, ['extra-skills-1']);
});

test('extra root labels use home shorthand and overrides preserve the grouped category', () => {
  const host = { skills: { load: { extraDirs: ['~/.agents/skills'] } } };
  const initial = normalizeConfig({ auth }, host);
  assert.equal(initial.roots.find(r => r.id === 'extra-skills-1').label, '~/.agents/skills');
  const changed = normalizeConfig({ auth, roots: [{ id: 'extra-skills-1', path: '~/other/skills', kind: 'skill', readOnly: true }] }, host);
  const extra = changed.roots.find(r => r.id === 'extra-skills-1');
  assert.equal(extra.sourceGroup, 'extra-skills');
  assert.equal(extra.label, '~/other/skills');
  assert.equal(extra.readOnly, true);
});

const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const names = ['buildTree', 'sortedFolders', 'visibleFiles'];
const functions = names.map(name => {
  const start = source.indexOf('function ' + name + '(');
  const end = source.indexOf('\n}', start) + 2;
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}).join('\n');
function treeHarness(order, files = []) {
  const state = { activeCategory: 'extra-skills', sidebarConfig: { folderOrder: order, extraSkillRoots: order } };
  const context = vm.createContext({ state, currentQuery: () => '', filteredBySearch: () => files });
  vm.runInContext(functions, context);
  return context;
}

test('tree keeps configured root order beyond nine roots and alphabetizes nested folders', () => {
  const order = Array.from({ length: 12 }, (_, i) => 'extra-skills-' + (i + 1));
  const context = treeHarness(order);
  const tree = context.buildTree([...order].reverse().flatMap(id => [{ path: id + '/z/SKILL.md' }, { path: id + '/a/SKILL.md' }]));
  assert.deepEqual(Array.from(context.sortedFolders(tree), pair => pair[0]), order);
  assert.deepEqual(Array.from(context.sortedFolders(tree.children.get(order[0])), pair => pair[0]), ['a', 'z']);
});

test('tree shows empty configured roots but search does not introduce unrelated folders', () => {
  const context = treeHarness(['extra-skills-1', 'extra-skills-2']);
  assert.equal(context.buildTree([]).children.size, 2);
  context.currentQuery = () => 'needle';
  assert.equal(context.buildTree([]).children.size, 0);
  context.currentQuery = () => '';
  context.state.activeCategory = 'all';
  assert.equal(context.buildTree([]).children.size, 0);
});

test('unified chip selects all extra directories and leaves ordinary skills separate', () => {
  const files = [{ path: 'extra-skills-1/A.md', category: 'extra-skills' }, { path: 'extra-skills-2/B.md', category: 'extra-skills' }, { path: 'skills/C.md', category: 'skills' }];
  const context = treeHarness([], files);
  assert.equal(context.visibleFiles().length, 2);
  context.state.activeCategory = 'skills';
  assert.equal(context.visibleFiles().length, 1);
});
