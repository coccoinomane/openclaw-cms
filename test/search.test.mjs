import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileSearchTokens, matchesSearch } from '../public/search.js';

test('search matches virtual paths, labels, multiple terms and compact tokens', () => {
  const file = { path: 'agent-editor/MEMORY.md', label: 'Editor / MEMORY.md', category: 'agent-editor' };
  assert.ok(matchesSearch(file, 'editor memory'));
  assert.ok(matchesSearch(file, 'agenteditor'));
  assert.ok(fileSearchTokens(file).includes('memory'));
  assert.equal(matchesSearch(file, 'topics memory'), false);
  assert.equal(matchesSearch(file, 'agent-other/MEMORY.md'), false);
  assert.ok(matchesSearch({ path: 'shared-context/rules.md', label: 'Team rules', category: 'shared-context' }, 'shared rules'));
  assert.ok(matchesSearch({ path: 'skills/google-chat/SKILL.md', label: 'Google chat', category: 'skills' }, 'google chat skill'));
});
