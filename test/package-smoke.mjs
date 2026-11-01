import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const packageRoot = path.resolve(process.argv[2] || '.');
const plugin = (await import(pathToFileURL(path.join(packageRoot, 'index.js')))).default;
const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'cms-package-'));
const probe = net.createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const password = crypto.randomBytes(24).toString('base64url');
const config = { port, autoDiscover: false, roots: [{ id: 'demo', path: temp }], auth: { users: [{ username: 'smoke', password }] } };
const hostConfig = { plugins: { entries: { 'openclaw-cms': { config } } } };
let service;
plugin.register({ registrationMode: 'full', config: hostConfig, pluginConfig: config, registerService(value) { service = value; } });
assert.ok(service);
const base = `http://127.0.0.1:${port}`;
const authorization = 'Basic ' + Buffer.from(`smoke:${password}`).toString('base64');
await fs.writeFile(path.join(temp, 'test.md'), '# Packaged fixture\n');
try {
  await service.start({ config: hostConfig, stateDir: temp });
  assert.equal((await fetch(base + '/api/files')).status, 401);
  assert.equal((await fetch(base + '/api/files', { headers: { authorization: 'Basic ' + Buffer.from('smoke:wrong').toString('base64') } })).status, 401);
  const list = await fetch(base + '/api/files', { headers: { authorization } });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).files[0].path, 'demo/test.md');
  assert.equal((await fetch(base + '/monaco/vs/loader.js', { headers: { authorization } })).status, 200);
  const original = await (await fetch(base + '/api/file?path=demo%2Ftest.md', { headers: { authorization } })).json();
  const saved = await fetch(base + '/api/save', { method: 'POST', headers: { authorization, origin: base, 'content-type': 'application/json', 'x-context-cms': '1' }, body: JSON.stringify({ path: 'demo/test.md', content: '# Packaged save\n', baseHash: original.hash }) });
  assert.equal(saved.status, 200);
  assert.equal(await fs.readFile(path.join(temp, 'test.md'), 'utf8'), '# Packaged save\n');
  await service.stop();
  await service.start({ config: hostConfig, stateDir: temp });
  assert.equal((await fetch(base + '/healthz', { headers: { authorization } })).status, 200);
  console.log('PASS: installed tarball registers, starts, authenticates, serves Monaco, saves a fixture, stops and restarts.');
} finally {
  await service.stop();
  await fs.rm(temp, { recursive: true, force: true });
}
