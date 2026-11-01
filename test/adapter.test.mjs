import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import plugin, { createContextCmsPlugin } from '../index.js';

function setup({ config = {}, hostConfig = {}, factory, loadServer, env = {} } = {}) {
  const events = [];
  const servers = [];
  const api = {
    registrationMode: 'full',
    pluginConfig: config,
    config: hostConfig,
    registerService(value) { this.service = value; },
  };
  const instance = createContextCmsPlugin({
    env,
    home: () => '/test/home',
    loadServer: loadServer ?? (async () => {
      events.push('load');
      return {
        async createCmsServer(options) {
          events.push(['create', options]);
          const server = factory ? await factory(options) : {
            async listen(address) { events.push(['listen', address]); },
            async close() { events.push('close'); },
          };
          servers.push(server);
          return server;
        },
      };
    }),
  });
  instance.register(api);
  return { api, events, servers, service: api.service };
}

test('default export is a plain plugin object; registration never imports or starts the server', () => {
  assert.equal(plugin.id, 'openclaw-cms');
  assert.equal(typeof plugin.register, 'function');
  const { service, events } = setup();
  assert.equal(service.id, 'openclaw-cms');
  assert.deepEqual(events, []);
  assert.ok(service.reload.configPrefixes.includes('plugins.entries.openclaw-cms.config'));
});

test('metadata and discovery modes register no services', () => {
  for (const registrationMode of ['discovery', 'tool-discovery', 'setup-only', 'setup-runtime', 'cli-metadata']) {
    plugin.register({ registrationMode, registerService() { assert.fail(registrationMode); } });
  }
});

test('start passes plugin/host config and actual stateDir; stop is idempotent', async () => {
  const config = { auth: { mode: 'external' } };
  const hostConfig = { agents: {} };
  const { service, events } = setup({ config, hostConfig });
  await service.start({ config: hostConfig, stateDir: '/host/state' });
  assert.deepEqual(events, [
    'load', ['create', { config, hostConfig, stateDir: '/host/state' }],
    ['listen', { host: '127.0.0.1', port: 8787 }],
  ]);
  await service.start({ stateDir: '/ignored' });
  await service.stop();
  await service.stop();
  assert.equal(events.filter((event) => event === 'close').length, 1);
});

test('service reload reads fresh context config instead of captured api config', async () => {
  const { service, events } = setup({ config: { port: 8787 } });
  await service.start({ stateDir: '/state' });
  await service.stop();
  const config = { host: '::1', port: 9000, auth: { mode: 'external' } };
  const hostConfig = { plugins: { entries: { 'openclaw-cms': { config } } } };
  await service.start({ config: hostConfig, stateDir: '/fresh/state' });
  assert.deepEqual(events.at(-2), ['create', { config, hostConfig, stateDir: '/fresh/state' }]);
  assert.deepEqual(events.at(-1), ['listen', { host: '::1', port: 9000 }]);
  await service.stop();
});

test('removed config does not resurrect captured credentials after reload', async () => {
  const { service, events } = setup({ config: { auth: { mode: 'external' } } });
  await service.start({ config: {}, stateDir: '/state' });
  assert.deepEqual(events[1][1].config, {});
  await service.stop();
});

test('fallback stateDir respects environment and home only when context omits stateDir', async () => {
  for (const [env, expected] of [
    [{}, '/test/home/.openclaw'],
    [{ OPENCLAW_STATE_DIR: '/custom/state' }, '/custom/state'],
    [{ OPENCLAW_STATE_DIR: '~/custom' }, '/test/home/custom'],
    [{ OPENCLAW_STATE_DIR: 'relative-state' }, resolve('relative-state')],
  ]) {
    const { service, events } = setup({ env });
    await service.start();
    assert.equal(events[1][1].stateDir, expected);
    await service.stop();
  }
  const { service, events } = setup({ env: { OPENCLAW_STATE_DIR: '/ignored' } });
  await service.start({ stateDir: '/actual' });
  assert.equal(events[1][1].stateDir, '/actual');
  await service.stop();
});

test('failed listen closes its server and permits a subsequent start', async () => {
  let attempts = 0;
  let closes = 0;
  const failure = new Error('listen failed');
  const { service } = setup({ factory: () => ({
    async listen() { if (++attempts === 1) throw failure; },
    async close() { closes++; },
  }) });
  await assert.rejects(service.start(), (error) => error === failure);
  assert.equal(closes, 1);
  await service.stop();
  await service.start();
  await service.stop();
  assert.equal(attempts, 2);
  assert.equal(closes, 2);
});

test('import and factory failures do not poison subsequent starts', async () => {
  for (const stage of ['import', 'factory']) {
    let attempts = 0;
    let closed = false;
    const failure = new Error(stage);
    const server = { async listen() {}, async close() { closed = true; } };
    const { service } = setup({ loadServer: async () => {
      if (stage === 'import' && ++attempts === 1) throw failure;
      return { async createCmsServer() {
        if (stage === 'factory' && ++attempts === 1) throw failure;
        return server;
      } };
    } });
    await assert.rejects(service.start(), (error) => error === failure);
    await service.stop();
    await service.start();
    await service.stop();
    assert.equal(closed, true);
  }
});

test('failed startup cleanup reports both errors and stop retries cleanup', async () => {
  const listenFailure = new Error('listen failed');
  const closeFailure = new Error('close failed');
  let closes = 0;
  const { service } = setup({ factory: () => ({
    async listen() { throw listenFailure; },
    async close() { if (++closes === 1) throw closeFailure; },
  }) });
  await assert.rejects(service.start(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [listenFailure, closeFailure]);
    return true;
  });
  await service.stop();
  assert.equal(closes, 2);
});

test('a failed stop is retried before creating a replacement server', async () => {
  let closes = 0;
  let creations = 0;
  const calls = [];
  const { service } = setup({ factory: () => {
    creations++;
    calls.push('create');
    return {
      async listen() { calls.push('listen'); },
      async close() {
        calls.push('close');
        if (++closes === 1) throw new Error('close failed');
      },
    };
  } });
  await service.start();
  await assert.rejects(service.stop(), /close failed/);
  await service.start();
  assert.equal(creations, 2);
  assert.deepEqual(calls, ['create', 'listen', 'close', 'close', 'create', 'listen']);
  await service.stop();
});

test('stop queued during startup waits for listen and closes once', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const { service } = setup({ factory: () => ({
    async listen() { calls.push('listen'); await blocked; calls.push('listened'); },
    async close() { calls.push('close'); },
  }) });
  const start = service.start();
  const duplicateStart = service.start();
  const stop = service.stop();
  release();
  await Promise.all([start, duplicateStart, stop]);
  assert.deepEqual(calls, ['listen', 'listened', 'close']);
});

test('invalid listener settings are rejected before loading the server', async () => {
  for (const config of [{ host: '0.0.0.0' }, { host: 'localhost' }, { port: 0 }, { port: 65536 }, { port: 1.5 }]) {
    const { service, events } = setup({ config });
    await assert.rejects(service.start());
    assert.deepEqual(events, []);
    await service.stop();
  }
});

test('manifest declares bounded settings, startup activation, and sensitive password hints', async () => {
  const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.equal(manifest.id, plugin.id);
  assert.deepEqual(manifest.activation, { onStartup: true });
  assert.deepEqual(manifest.categories, ['context']);
  assert.equal(manifest.configSchema.additionalProperties, false);
  const properties = manifest.configSchema.properties;
  assert.equal(properties.basePath, undefined);
  assert.deepEqual(properties.host.enum, ['127.0.0.1', '::1']);
  assert.equal(properties.port.default, 8787);
  assert.equal(properties.autoDiscover.default, true);
  assert.equal(properties.maxFileBytes.maximum, 2097152);
  assert.equal(properties.maxWalkDepth.maximum, 20);
  const user = properties.auth.properties.users.items;
  assert.equal(user.oneOf.length, 2);
  const username = new RegExp(user.properties.username.pattern);
  for (const invalid of ['', 'a:b', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u0085b']) assert.equal(username.test(invalid), false);
  assert.equal(username.test('editor@example.com'), true);
  const envName = new RegExp(user.properties.passwordEnv.pattern);
  assert.equal(envName.test('CMS_PASSWORD_1'), true);
  assert.equal(envName.test('1BAD'), false);
  assert.equal(manifest.uiHints['auth.users[].password'].sensitive, true);
  assert.equal(manifest.controlUi, undefined);
  assert.equal(manifest.tools, undefined);
});
