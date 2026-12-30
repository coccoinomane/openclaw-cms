import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import Fastify from 'fastify';
import basicAuth from '@fastify/basic-auth';
import MarkdownIt from 'markdown-it';
import { diffLines } from 'diff';
import { encodingForModel, getEncoding } from 'js-tiktoken';
import { normalizeConfig } from './config.js';
import { githubFileUrl } from './github.js';
import { createFileStore, hashText as sha256 } from './files.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const MONACO_ROOT = path.join(path.dirname(require.resolve('monaco-editor/package.json')), 'min');
const STATIC_CONTENT_TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
let tokenEncoding;

export async function createCmsServer({ config = {}, hostConfig = {}, stateDir } = {}) {
const settings = normalizeConfig(config, hostConfig, stateDir);
const store = createFileStore(settings);
const MAX_FILE_BYTES = settings.maxFileBytes;
const app = Fastify({ logger: false, bodyLimit: MAX_FILE_BYTES * 6 + 65536 });
try {
let saveQueue = Promise.resolve();
let assetVersionCache = { stamp: '', version: '' };
const tokenCountCache = new Map();
const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
if (!tokenEncoding) {
  try { tokenEncoding = encodingForModel('gpt-4o'); }
  catch { tokenEncoding = getEncoding('cl100k_base'); }
}
const SECRET_PATTERNS = [
  { name: 'private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'OpenAI-style token', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/ },
  { name: 'generic secret assignment', re: /\b(api[_-]?key|secret|token|password|passwd|pwd)\b\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{20,}/i }
];

function normalizeRelative(input) {
  if (typeof input !== 'string') return null;
  const cleaned = input.replaceAll('\\', '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(cleaned);
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) return null;
  if (path.isAbsolute(input)) return null;
  return normalized;
}

function renderDiffParts(parts) {
  return parts.map((part) => ({
    added: Boolean(part.added),
    removed: Boolean(part.removed),
    value: part.value
  }));
}

function countTokens(content) {
  return tokenEncoding.encode(String(content || '')).length;
}

async function tokenCountForFile(file, content) {
  const key = `${file.path}:${sha256(content)}`;
  const cached = tokenCountCache.get(key);
  if (typeof cached === 'number') return cached;
  const tokens = countTokens(content);
  tokenCountCache.set(key, tokens);
  if (tokenCountCache.size > 512) tokenCountCache.delete(tokenCountCache.keys().next().value);
  return tokens;
}

function securityHeaders(reply) {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'same-origin');
  reply.header('X-Frame-Options', 'DENY');
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-eval'; worker-src 'self' blob:; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  );
}

function preventAppCaching(reply) {
  reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  reply.header('Pragma', 'no-cache');
  reply.header('Expires', '0');
}

async function currentAssetVersion() {
  const assetPaths = [
    path.join(APP_ROOT, 'public', 'index.html'),
    path.join(APP_ROOT, 'public', 'app.js'),
    path.join(APP_ROOT, 'public', 'search.js'),
    path.join(APP_ROOT, 'public', 'styles.css')
  ];
  const stats = await Promise.all(assetPaths.map((assetPath) => fs.stat(assetPath)));
  const stamp = stats.map((stat) => `${stat.size}:${stat.mtimeMs}`).join('|');

  if (assetVersionCache.stamp === stamp) return assetVersionCache.version;

  const hash = crypto.createHash('sha256');
  for (const assetPath of assetPaths) hash.update(await fs.readFile(assetPath));
  assetVersionCache = { stamp, version: hash.digest('hex').slice(0, 12) };
  return assetVersionCache.version;
}

async function renderIndexHtml() {
  const [html, version] = await Promise.all([
    fs.readFile(path.join(APP_ROOT, 'public', 'index.html'), 'utf8'),
    currentAssetVersion()
  ]);
  return html
    .replace('href="/styles.css"', `href="/styles.css?v=${version}"`)
    .replace('src="/app.js"', `src="/app.js?v=${version}"`);
}

async function renderAppJs() {
  const [js, version] = await Promise.all([
    fs.readFile(path.join(APP_ROOT, 'public', 'app.js'), 'utf8'),
    currentAssetVersion()
  ]);
  return js.replace("from './search.js';", `from './search.js?v=${version}';`);
}

function enqueueSave(work) {
  const run = saveQueue.then(work, work);
  saveQueue = run.catch(() => {});
  return run;
}

async function serveStaticAsset(rootPath, requestedPath) {
  const normalized = normalizeRelative(requestedPath);
  if (!normalized) throw Object.assign(new Error('Invalid asset.'), { statusCode: 400 });

  const absPath = path.resolve(rootPath, normalized);
  const realRoot = await fs.realpath(rootPath);
  const realFile = await fs.realpath(absPath).catch(() => null);

  if (!realFile) {
    throw Object.assign(new Error('Asset not found.'), { statusCode: 404 });
  }

  if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error('Asset path outside the allowed directory.'), { statusCode: 403 });
  }

  const stat = await fs.stat(realFile);
  if (!stat.isFile()) {
    throw Object.assign(new Error('Asset unavailable.'), { statusCode: 404 });
  }

  return { realFile, ext: path.extname(realFile).toLowerCase() };
}


const unauthorized = () => Object.assign(new Error('Invalid credentials.'), { statusCode: 401 });
const failures = new Map();
if (settings.auth.mode === 'basic') {
  const users = new Map(settings.auth.users.map(user => [user.username, crypto.createHash('sha256').update(user.password).digest()]));
  await app.register(basicAuth, {
    authenticate: { realm: 'OpenClaw CMS' },
    async validate(username, password, request) {
      const now = Date.now();
      const state = failures.get(request.ip);
      const expected = users.get(username);
      const supplied = crypto.createHash('sha256').update(password).digest();
      const matches = crypto.timingSafeEqual(expected || Buffer.alloc(32), supplied);
      if (!expected || !matches) {
        if (state && state.until > now && state.count >= 20) throw Object.assign(new Error('Too many failed login attempts. Retry in one minute.'), { statusCode: 429 });
        const next = state && state.until > now ? state : { count: 0, until: now + 60000 };
        next.count++;
        failures.set(request.ip, next);
        if (failures.size > 1024) failures.delete(failures.keys().next().value);
        throw unauthorized();
      }
      failures.delete(request.ip);
      request.cmsUser = username;
    }
  });
}

app.addHook('onRequest', async (request, reply) => {
  securityHeaders(reply);
  preventAppCaching(reply);
  let host;
  try { host = new URL(`http://${request.headers.host}`).hostname; }
  catch { throw Object.assign(new Error('Invalid Host header.'), { statusCode: 400 }); }
  const hosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
  if (settings.publicOrigin) hosts.add(new URL(settings.publicOrigin).hostname);
  if (!hosts.has(host)) throw Object.assign(new Error('Host is not allowed. Set publicOrigin for a reverse proxy.'), { statusCode: 403 });
  if (settings.auth.mode === 'basic') await new Promise((resolve, reject) => app.basicAuth(request, reply, error => error ? reject(error) : resolve()));
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    if (request.headers['x-context-cms'] !== '1') throw Object.assign(new Error('Missing CMS request header.'), { statusCode: 403 });
    const origin = request.headers.origin;
    const expectedOrigin = settings.publicOrigin || `${request.protocol}://${request.headers.host}`;
    if ((origin && origin !== expectedOrigin) || request.headers['sec-fetch-site'] === 'cross-site') throw Object.assign(new Error('Cross-origin writes are not allowed.'), { statusCode: 403 });
    if (!(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw Object.assign(new Error('JSON body required.'), { statusCode: 415 });
  }
});

app.setErrorHandler((error, request, reply) => {
  const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  if (statusCode === 429) reply.header('Retry-After', '60');
  reply.status(statusCode).send({ ok: false, error: statusCode >= 500 ? 'CMS request failed.' : error.message, details: error.details });
});

function bodyContent(request) {
  const content = request.body?.content;
  if (typeof content !== 'string') throw Object.assign(new Error('content must be a string.'), { statusCode: 400 });
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw Object.assign(new Error('Content exceeds the configured size limit.'), { statusCode: 413 });
  return content;
}
app.get('/', async (request, reply) => {
  preventAppCaching(reply);
  reply.type('text/html; charset=utf-8');
  return renderIndexHtml();
});

app.get('/app.js', async (request, reply) => {
  preventAppCaching(reply);
  reply.type('application/javascript; charset=utf-8');
  return renderAppJs();
});

app.get('/search.js', async (request, reply) => {
  preventAppCaching(reply);
  reply.type('application/javascript; charset=utf-8');
  return fs.readFile(path.join(APP_ROOT, 'public', 'search.js'), 'utf8');
});

app.get('/styles.css', async (request, reply) => {
  preventAppCaching(reply);
  reply.type('text/css; charset=utf-8');
  return fs.readFile(path.join(APP_ROOT, 'public', 'styles.css'), 'utf8');
});

app.get('/monaco/*', async (request, reply) => {
  const asset = await serveStaticAsset(MONACO_ROOT, request.params['*']);
  reply.type(STATIC_CONTENT_TYPES[asset.ext] || 'application/octet-stream');
  reply.header('Cache-Control', 'private, max-age=3600');
  return createReadStream(asset.realFile);
});


app.get('/healthz', async () => ({ ok: true, service: 'openclaw-cms' }));
app.get('/api/files', async () => ({ ok: true, ...await store.list() }));
app.get('/api/file', async (request) => {
  const { file, content, hash } = await store.read(request.query?.path);
  return { ok: true, file: { ...store.publicFile(file), tokens: await tokenCountForFile(file, content) }, content, hash };
});
app.get('/api/github', async (request) => {
  const { file } = await store.read(request.query?.path);
  return { ok: true, url: await githubFileUrl(file.abs) };
});
app.post('/api/preview', async (request) => ({ ok: true, html: md.render(bodyContent(request)) }));
app.post('/api/diff', async (request) => {
  const next = bodyContent(request);
  const current = await store.read(request.body?.path);
  return { ok: true, diff: renderDiffParts(diffLines(current.content, next)) };
});
app.post('/api/save', async (request) => enqueueSave(async () => {
  const content = bodyContent(request);
  const hits = SECRET_PATTERNS.filter(pattern => pattern.re.test(content)).map(pattern => pattern.name);
  if (hits.length) throw Object.assign(new Error('Save blocked: possible secret detected.'), { statusCode: 422, details: hits });
  if (request.body.baseHash !== undefined && typeof request.body.baseHash !== 'string') throw Object.assign(new Error('Invalid baseHash.'), { statusCode: 400 });
  const result = await store.save(request.body?.path, content, request.body?.baseHash);
  return { ok: true, ...result, message: result.noChange ? 'No changes to save.' : 'Saved to disk.', editedBy: request.cmsUser || 'external', tokens: countTokens(content) };
}));
app.get('/api/raw/*', async (request, reply) => {
  const { content } = await store.read(request.params['*']);
  reply.type('text/plain; charset=utf-8');
  return content;
});
await app.ready();
return app;
} catch (error) {
  try { await app.close(); }
  catch (cleanupError) { throw new AggregateError([error, cleanupError], 'CMS construction and cleanup failed.'); }
  throw error;
}
}
