import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCmsServer } from '../src/server.js';
import { normalizeConfig } from '../src/config.js';

let temp, app;
const password = 'fixture-only-password';
const auth = (username = 'editor', secret = password) => 'Basic ' + Buffer.from(`${username}:${secret}`).toString('base64');
const headers = { authorization: auth(), 'x-context-cms': '1', 'content-type': 'application/json' };
const fileUrl = virtual => '/api/file?path=' + encodeURIComponent(virtual);
async function put(relative, content = '# Fixture\n') {
  const target = path.join(temp, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}
function request(url, payload, extra = {}) {
  return app.inject({ method: payload === undefined ? 'GET' : 'POST', url, headers: { ...headers, ...extra }, ...(payload === undefined ? {} : { payload }) });
}

before(async () => {
  temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'context-cms-test-'));
  await put('workspace/AGENTS.md');
  await put('workspace/BOOTSTRAP.md');
  await put('workspace/MEMORY.md');
  await put('workspace/random.md');
  await put('workspace/memory/2026-11-01.md');
  await put('workspace/skills/demo/SKILL.md');
  await put('workspace/skills/hidden/SKILL.md');
  await put('topics/topic.md');
  await put('topics/.hidden.md');
  await put('topics/credentials/private.md');
  await put('shared/context/rules.md');
  await put('external/another/SKILL.md');
  await put('readonly/a.md');
  await put('outside/secret.md');
  await fs.symlink(path.join(temp, 'outside/secret.md'), path.join(temp, 'topics/file-link.md'));
  await fs.symlink(path.join(temp, 'outside'), path.join(temp, 'topics/dir-link'));
  await fs.symlink(path.join(temp, 'topics/topic.md'), path.join(temp, 'topics/internal-link.md'));
  await fs.symlink(path.join(temp, 'topics'), path.join(temp, 'linked-root'));
  await fs.link(path.join(temp, 'outside/secret.md'), path.join(temp, 'topics/hardlink.md'));
  app = await createCmsServer({ stateDir: temp, hostConfig: { agents: { entries: { main: { workspace: path.join(temp, 'workspace') } } }, skills: { load: { extraDirs: [path.join(temp, 'external')] } } }, config: { auth: { users: [{ username: 'editor', password }, { username: 'second', password: 'second-pass' }] }, roots: [{ id: 'readonly', path: path.join(temp, 'readonly'), readOnly: true }, { id: 'linked', path: path.join(temp, 'linked-root') }], exclude: ['agent-main/skills/hidden/**'] } });
});
after(async () => { await app?.close(); if (temp) await fs.rm(temp, { recursive: true, force: true }); });

test('Basic Auth protects page, API, health, raw and Monaco assets', async () => {
  for (const url of ['/', '/api/files', '/api/github?path=topics/topic.md', '/healthz', '/api/raw/topics/topic.md', '/monaco/vs/loader.js', '/app.js', '/styles.css']) {
    const response = await app.inject({ url });
    assert.equal(response.statusCode, 401, url);
    assert.match(response.headers['www-authenticate'], /Basic/);
  }
  assert.equal((await request('/api/files', undefined, { authorization: auth('editor', 'wrong') })).statusCode, 401);
  assert.equal((await request('/api/files', undefined, { authorization: auth('second', 'second-pass') })).statusCode, 200);
});

test('auto discovery includes standard bootstrap, skills, topics and external skill roots', async () => {
  const response = await request('/api/files');
  assert.equal(response.statusCode, 200);
  const { files, sidebar } = response.json();
  const paths = files.map(f => f.path);
  for (const p of ['agent-main/AGENTS.md', 'agent-main/BOOTSTRAP.md', 'agent-main/MEMORY.md', 'agent-main/skills/demo/SKILL.md', 'topics/topic.md', 'shared-context/rules.md', 'extra-skills-1/another/SKILL.md']) assert.ok(paths.includes(p), p);
  for (const fragment of ['memory/', 'random.md', 'hidden', 'credentials', 'link', 'outside']) assert.ok(!paths.some(p => p.includes(fragment)), fragment);
  assert.ok(sidebar.groups.length);
  assert.ok(files.every(f => !Object.hasOwn(f, 'abs')));
});

test('read and raw API return content without internal filesystem paths', async () => {
  const result = (await request(fileUrl('topics/topic.md'))).json();
  assert.equal(result.content, '# Fixture\n');
  assert.equal(result.hash.length, 64);
  assert.ok(result.file.tokens > 0);
  assert.equal(result.file.readOnly, false);
  assert.ok(!JSON.stringify(result).includes(temp));
  assert.equal((await request('/api/raw/topics/topic.md')).body, '# Fixture\n');
});

test('rejects traversal, unknown roots, hidden files, symlinks and hardlinks', async () => {
  for (const p of ['../outside/secret.md', 'topics/../outside/secret.md', '/topics/topic.md', 'topics\\topic.md', 'topics//topic.md']) assert.equal((await request(fileUrl(p))).statusCode, 400, p);
  for (const p of ['outside/secret.md', 'topics/.hidden.md', 'topics/credentials/private.md', 'topics/file-link.md', 'topics/internal-link.md', 'topics/dir-link/secret.md', 'linked/topic.md', 'topics/hardlink.md', 'agent-main/random.md', 'agent-main/skills/hidden/SKILL.md', 'agent-main/memory/2026-11-01.md']) assert.equal((await request(fileUrl(p))).statusCode, 403, p);
});

test('GitHub lookup requires the same access as opening a file', async () => {
  for (const p of ['../test.md', 'topics/file-link.md', 'topics/hardlink.md', 'agent-main/skills/hidden/SKILL.md', 'outside/secret.md', 'topics/missing.md']) {
    const url = '/api/github?path=' + encodeURIComponent(p);
    const denied = await request(url);
    assert.equal(denied.statusCode, (await request(fileUrl(p))).statusCode);
    assert.ok(denied.statusCode >= 400 && !denied.body.includes(temp));
  }
  assert.deepEqual((await request('/api/github?path=readonly/a.md')).json(), { ok: true, url: null });
});

test('saves with matching hash, detects conflicts and keeps API hash optional', async () => {
  const virtual = 'agent-main/AGENTS.md';
  const current = (await request(fileUrl(virtual))).json();
  await fs.chmod(path.join(temp, 'workspace/AGENTS.md'), 0o600);
  const saved = await request('/api/save', { path: virtual, content: '# Updated\n', baseHash: current.hash });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().editedBy, 'editor');
  assert.equal(saved.json().message, 'Saved to disk.');
  assert.equal(await fs.readFile(path.join(temp, 'workspace/AGENTS.md'), 'utf8'), '# Updated\n');
  assert.equal((await fs.stat(path.join(temp, 'workspace/AGENTS.md'))).mode & 0o777, 0o600);
  const stale = await request('/api/save', { path: virtual, content: '# Stale\n', baseHash: current.hash });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, 'The file changed on disk. Reload it before saving.');
  assert.equal((await request('/api/save', { path: virtual, content: '# Direct API\n' })).statusCode, 200);
  assert.equal((await request('/api/save', { path: virtual, content: '# Direct API\n' })).json().noChange, true);
});

test('concurrent CMS saves with the same base hash do not silently overwrite', async () => {
  const virtual = 'topics/topic.md';
  const { hash } = (await request(fileUrl(virtual))).json();
  const results = await Promise.all(['# A\n', '# B\n'].map(content => request('/api/save', { path: virtual, content, baseHash: hash })));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
});

test('read-only roots cannot be saved', async () => {
  const result = (await request(fileUrl('readonly/a.md'))).json();
  assert.equal(result.file.readOnly, true);
  assert.equal((await request('/api/save', { path: 'readonly/a.md', content: '# Nope' })).statusCode, 403);
});

test('external file changes invalidate the browser hash', async () => {
  const virtual = 'shared-context/rules.md';
  const { hash } = (await request(fileUrl(virtual))).json();
  await put('shared/context/rules.md', '# External edit\n');
  assert.equal((await request('/api/save', { path: virtual, content: '# Browser edit\n', baseHash: hash })).statusCode, 409);
});

test('source switched to symlink after listing is refused', async () => {
  await put('topics/replaced.md');
  await request('/api/files');
  await fs.unlink(path.join(temp, 'topics/replaced.md'));
  await fs.symlink(path.join(temp, 'outside/secret.md'), path.join(temp, 'topics/replaced.md'));
  assert.equal((await request('/api/save', { path: 'topics/replaced.md', content: '# Nope' })).statusCode, 403);
});

test('JSON/CSRF header and same-origin checks protect writes', async () => {
  const payload = { content: '# Preview' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/preview', headers: { authorization: auth(), 'content-type': 'application/json' }, payload })).statusCode, 403);
  assert.equal((await request('/api/preview', payload, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await request('/api/preview', payload, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await request('/api/preview', payload, { origin: 'http://localhost:80' })).statusCode, 200);
  assert.equal((await request('/api/files', undefined, { host: 'evil.example' })).statusCode, 403);
});

test('preview escapes raw HTML and diff reports changes', async () => {
  const preview = await request('/api/preview', { content: '<script>alert(1)</script>' });
  assert.equal(preview.statusCode, 200);
  assert.ok(!preview.json().html.includes('<script>'));
  const diff = await request('/api/diff', { path: 'readonly/a.md', content: '# Changed\n' });
  assert.ok(diff.json().diff.some(p => p.added));
});

test('validates body, file size and existing-only writes', async () => {
  assert.equal((await request('/api/save', { path: 'topics/topic.md', content: null })).statusCode, 400);
  assert.equal((await request('/api/preview', { content: 'x'.repeat(524289) })).statusCode, 413);
  assert.equal((await request('/api/save', { path: 'topics/new.md', content: '# New' })).statusCode, 404);
  const blocked = await request('/api/save', { path: 'topics/topic.md', content: 'token: ' + 'x'.repeat(40) });
  assert.equal(blocked.statusCode, 422);
  assert.equal(blocked.json().error, 'Save blocked: possible secret detected.');
});

test('assets are self-hosted and private; unrelated HTML files are not served', async () => {
  assert.equal((await request('/monaco/vs/loader.js')).statusCode, 200);
  const index = await request('/');
  assert.equal(index.statusCode, 200);
  assert.match(index.body, /monaco/);
  assert.match(index.body, /<html lang="en">/);
  assert.match(index.body, /aria-label="Open file picker"/);
  assert.match(index.body, /aria-label="Clear search"/);
  assert.match(index.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await request('/unlisted/example.html')).statusCode, 404);
});

test('external authentication is explicit and ignores untrusted identity headers', async () => {
  const server = await createCmsServer({ stateDir: temp, config: { auth: { mode: 'external' }, publicOrigin: 'https://cms.example.org', autoDiscover: false, roots: [{ id: 'topics', path: path.join(temp, 'topics') }] } });
  try {
    assert.equal((await server.inject({ url: '/api/files', headers: { host: 'cms.example.org' } })).statusCode, 200);
    const result = await server.inject({ method: 'POST', url: '/api/save', headers: { host: 'cms.example.org', origin: 'https://cms.example.org', 'x-context-cms': '1', 'content-type': 'application/json', 'cf-access-authenticated-user-email': 'forged@example.org' }, payload: { path: 'topics/topic.md', content: '# External mode\n' } });
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().editedBy, 'external');
  } finally { await server.close(); }
});

test('Basic Auth fails closed for empty, unresolved, duplicate or malformed accounts', async () => {
  for (const authConfig of [{}, { users: [] }, { users: [{ username: 'editor', password: '' }] }, { users: [{ username: 'editor', password: '${MISSING}' }] }, { users: [{ username: 'bad:user', password }] }, { users: [{ username: 'editor', password }, { username: 'editor', password }] }, { users: [{ username: 'editor', password, passwordEnv: 'ANY' }] }, { mode: 'none' }]) {
    await assert.rejects(createCmsServer({ config: { auth: authConfig }, stateDir: temp }));
  }
});

test('passwordEnv resolves environment without loading arbitrary dotenv files', () => {
  process.env.CMS_TEST_PASSWORD = 'test-env-password';
  try {
    const normalized = normalizeConfig({ auth: { users: [{ username: 'editor', passwordEnv: 'CMS_TEST_PASSWORD' }] } }, {}, temp);
    assert.equal(normalized.auth.users[0].password, 'test-env-password');
  } finally { delete process.env.CMS_TEST_PASSWORD; }
  assert.throws(() => normalizeConfig({ auth: { users: [{ username: 'editor', passwordEnv: 'CMS_TEST_PASSWORD' }] } }, {}, temp));
});

test('source overrides, discovery opt-out and legacy agent list are supported', () => {
  const external = { mode: 'external' };
  const overridden = normalizeConfig({ auth: external, roots: [{ id: 'topics', path: path.join(temp, 'readonly'), readOnly: true }] }, {}, temp);
  assert.equal(overridden.roots.filter(r => r.id === 'topics').length, 1);
  assert.equal(overridden.roots.find(r => r.id === 'topics').readOnly, true);
  assert.equal(normalizeConfig({ auth: external, autoDiscover: false }, {}, temp).roots.length, 0);
  assert.ok(normalizeConfig({ auth: external }, { agents: { list: [{ id: 'custom', workspace: path.join(temp, 'workspace') }] } }, temp).roots.some(r => r.id === 'agent-custom'));
  assert.throws(() => normalizeConfig({ auth: external, host: '0.0.0.0' }, {}, temp));
  assert.throws(() => normalizeConfig({ auth: external, publicOrigin: 'https://example.org/path' }, {}, temp));
  assert.throws(() => normalizeConfig({ auth: external, roots: [{ id: '../escape', path: temp }] }, {}, temp));
});

test('atomic save preserves existing mode even under a restrictive umask', async () => {
  await put('topics/mode.md');
  await fs.chmod(path.join(temp, 'topics/mode.md'), 0o640);
  const previous = process.umask(0o077);
  try {
    assert.equal((await request('/api/save', { path: 'topics/mode.md', content: '# Mode preserved\n' })).statusCode, 200);
    assert.equal((await fs.stat(path.join(temp, 'topics/mode.md'))).mode & 0o777, 0o640);
  } finally { process.umask(previous); }
});

test('failed-login throttle does not lock out valid accounts behind the same proxy', async () => {
  const invalid = { authorization: auth('editor', 'incorrect') };
  for (let i = 0; i < 20; i++) assert.equal((await request('/api/files', undefined, invalid)).statusCode, 401);
  const blocked = await request('/api/files', undefined, invalid);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.headers['retry-after'], '60');
  assert.equal((await request('/api/files', undefined, { authorization: auth('second', 'second-pass') })).statusCode, 200);
  assert.equal((await request('/api/files')).statusCode, 200);
});

test('runtime account validation also rejects C1 control characters', () => {
  assert.throws(() => normalizeConfig({ auth: { users: [{ username: 'bad\u0085name', password }] } }, {}, temp));
});
