import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import plugin from '../index.js';

const json = async (file) => JSON.parse(await readFile(new URL('../' + file, import.meta.url), 'utf8'));

test('public package, lockfile, manifest and adapter share an identity and version', async () => {
  const [pkg, lock, manifest] = await Promise.all(['package.json', 'package-lock.json', 'openclaw.plugin.json'].map(json));
  assert.equal(pkg.name, 'openclaw-cms');
  assert.equal(plugin.id, pkg.name);
  assert.equal(manifest.id, pkg.name);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.ok(pkg.files.includes('docs/'));
});

test('README documents disabled installation and a valid authentication configuration', async () => {
  const text = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const pkg = await json('package.json');
  assert.ok(text.includes('git:github.com/coccoinomane/openclaw-cms@v' + pkg.version + ' --no-enable'));
  const configBlock = text.split('```json')[1].split('```')[0];
  const entry = JSON.parse(configBlock).plugins.entries[plugin.id];
  assert.equal(entry.enabled, false);
  assert.equal(entry.config.auth.mode, 'basic');
  assert.equal(entry.config.auth.users[0].username, 'editor');
  assert.ok(text.includes('openclaw config validate --json'));
  assert.ok(text.includes('openclaw plugins enable ' + plugin.id));
});
