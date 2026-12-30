import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { githubFileUrl } from '../src/github.js';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

test('GitHub links use the closest repository and only literal tracked paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cms-git-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  try { git(root, '--version'); } catch { return t.skip('Git unavailable'); }
  const repo = path.join(root, 'parent');
  const source = path.join(root, 'child');
  for (const dir of [repo, source]) {
    await fs.mkdir(path.join(dir, 'a b'), { recursive: true });
    git(dir, 'init', '-q', '-b', 'test/topic');
    await fs.writeFile(path.join(dir, 'a b', '-#é?.md'), 'demo');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'Fixture');
  }

  const file = path.join(repo, 'a b', '-#é?.md');
  const encoded = '/a%20b/-%23%C3%A9%3F.md';
  git(repo, 'remote', 'add', 'origin', 'https://user:fixture@github.com/demo/parent.git');
  assert.equal(await githubFileUrl(file), 'https://github.com/demo/parent/blob/test/topic' + encoded);
  const untracked = path.join(repo, 'a b', '*.md');
  await fs.writeFile(untracked, 'new');
  assert.equal(await githubFileUrl(untracked), null);
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'nested');
  const sub = path.join(repo, 'nested');
  const child = path.join(sub, 'a b', '-#é?.md');
  assert.equal(await githubFileUrl(child), null);
  git(sub, 'remote', 'set-url', 'origin', 'git@github.com:demo/sub.git');
  assert.equal(await githubFileUrl(child), 'https://github.com/demo/sub/blob/test/topic' + encoded);
  git(sub, 'checkout', '-q', '--detach');
  git(sub, 'remote', 'set-url', 'origin', 'ssh://git@github.com/demo/sub.git');
  assert.equal(await githubFileUrl(child), 'https://github.com/demo/sub/blob/' + git(sub, 'rev-parse', 'HEAD') + encoded);
  for (const invalid of ['https://github.com.example.org/demo/sub', 'https://github.com@other.example/demo/sub', 'https://github.com/demo/sub?auth=fixture']) {
    git(sub, 'remote', 'set-url', 'origin', invalid);
    assert.equal(await githubFileUrl(child), null);
  }
});
