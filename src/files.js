import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const bootstrap = new Set(['AGENTS.md', 'MEMORY.md', 'TOOLS.md', 'USER.md', 'SOUL.md', 'IDENTITY.md', 'HEARTBEAT.md', 'BOOTSTRAP.md']);
const skipped = new Set(['node_modules', 'out', 'credentials', 'sessions', 'codex-home', 'memory']);
const error = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const within = (root, target) => target === root || target.startsWith(root + path.sep);
export const hashText = text => crypto.createHash('sha256').update(text).digest('hex');

function glob(pattern) {
  let result = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') { result += '(?:.*/)?'; i += 2; }
      else { result += '.*'; i++; }
    } else if (c === '*') result += '[^/]*';
    else if (c === '?') result += '[^/]';
    else result += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(result + '$');
}

async function noSymlinks(absolute) {
  const parsed = path.parse(absolute);
  let cursor = parsed.root;
  for (const component of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, component);
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink()) throw error('Symlink paths are not exposed by the CMS.', 403);
  }
}

export function createFileStore(config) {
  const roots = new Map(config.roots.map(root => [root.id, root]));
  const exclusions = config.exclude.map(glob);
  const isExcluded = virtual => exclusions.some(re => re.test(virtual));
  const readOnly = abs => config.roots.some(root => root.readOnly && within(root.path, abs));

  function permitted(root, relative) {
    const parts = relative.split('/');
    if (!relative.endsWith('.md') || parts.some(p => !p || p === '.' || p === '..' || p.startsWith('.') || skipped.has(p))) return false;
    if (parts.length - 1 > config.maxWalkDepth) return false;
    if (root.kind === 'workspace' && !((parts.length === 1 && bootstrap.has(relative)) || parts[0] === 'skills')) return false;
    const virtual = `${root.id}/${relative}`;
    for (let i = 1; i <= parts.length; i++) {
      const prefix = `${root.id}/${parts.slice(0, i).join('/')}`;
      if (isExcluded(prefix) || isExcluded(prefix + '/')) return false;
    }
    return !isExcluded(root.id) && !isExcluded(root.id + '/') && !isExcluded(virtual);
  }

  async function metadata(root, relative) {
    if (!permitted(root, relative)) throw error('File is not exposed by the CMS.', 403);
    const abs = path.join(root.path, ...relative.split('/'));
    if (!within(root.path, abs)) throw error('Invalid file path.', 400);
    await noSymlinks(abs);
    const stat = await fs.lstat(abs);
    if (!stat.isFile() || stat.nlink !== 1) throw error('Only regular, non-linked Markdown files are supported.', 403);
    if (stat.size > config.maxFileBytes) throw error('File exceeds the configured size limit.', 413);
    return { path: `${root.id}/${relative}`, label: `${root.label} / ${relative}`, category: root.sourceGroup || root.id, size: stat.size, mtime: stat.mtime.toISOString(), readOnly: readOnly(abs), abs, root, stat };
  }

  async function resolve(virtual) {
    if (typeof virtual !== 'string' || virtual.includes('\\') || virtual.includes('\0') || virtual.split('/').some(p => !p || p === '.' || p === '..')) throw error('Invalid file path.', 400);
    const [id, ...parts] = virtual.split('/');
    const root = roots.get(id);
    if (!root || parts.length === 0) throw error('File is not exposed by the CMS.', 403);
    try { return await metadata(root, parts.join('/')); }
    catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw error('File not found.', 404); throw e; }
  }

  function publicFile({ abs, root, stat, ...file }) { return file; }

  async function list() {
    const files = [];
    const seen = new Set();
    async function walk(root, directory, depth = 0) {
      if (depth > config.maxWalkDepth) return;
      await noSymlinks(directory);
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink() || skipped.has(entry.name)) continue;
        const abs = path.join(directory, entry.name);
        const relative = path.relative(root.path, abs).split(path.sep).join('/');
        const virtual = `${root.id}/${relative}`;
        if (isExcluded(virtual) || isExcluded(virtual + '/')) continue;
        if (entry.isDirectory()) {
          if (root.kind !== 'workspace' || depth > 0 || entry.name === 'skills') await walk(root, abs, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          try {
            const file = await metadata(root, relative);
            if (!seen.has(file.abs)) { seen.add(file.abs); files.push(publicFile(file)); }
          } catch (e) { if (![403, 404, 413].includes(e.statusCode) && !['ENOENT', 'EACCES'].includes(e.code)) throw e; }
        }
      }
    }
    for (const root of roots.values()) {
      if (isExcluded(root.id) || isExcluded(root.id + '/')) continue;
      try { await walk(root, root.path); }
      catch (e) { if (e.statusCode !== 403 && !['ENOENT', 'ENOTDIR', 'EACCES'].includes(e.code)) throw e; }
    }
    const agents = config.roots.filter(r => r.kind === 'workspace');
    const personal = [], service = [];
    for (const root of agents) {
      let hasSoul = false;
      if (root.agentType === 'auto') {
        try {
          const soul = path.join(root.path, 'SOUL.md');
          await noSymlinks(soul);
          const stat = await fs.lstat(soul);
          hasSoul = stat.isFile() && stat.nlink === 1;
        } catch (e) {
          if (e.statusCode !== 403 && !['ENOENT', 'ENOTDIR', 'EACCES'].includes(e.code)) throw e;
        }
      }
      (root.agentType === 'personal' || (root.agentType === 'auto' && hasSoul) ? personal : service).push(root);
    }
    const groups = [{ key: 'all', label: 'Tutto', type: 'all' }];
    if (personal.length) groups.push({ header: 'Agenti personali', chips: personal.map(r => ({ key: r.id, label: r.label })) });
    if (service.length) groups.push({ header: 'Sotto-agenti', chips: service.map(r => ({ key: r.id, label: r.label })) });
    const sharedChips = [], seenGroups = new Set();
    for (const root of config.roots.filter(r => r.kind !== 'workspace')) {
      const key = root.sourceGroup || root.id;
      if (seenGroups.has(key)) continue;
      seenGroups.add(key);
      sharedChips.push({ key, label: key === 'extra-skills' ? 'Extra skills' : root.label });
    }
    if (sharedChips.length) groups.push({ header: 'Contesto condiviso', chips: sharedChips });
    return { files: files.sort((a, b) => a.path.localeCompare(b.path)), sidebar: {
      groups, folderLabels: Object.fromEntries(config.roots.map(r => [r.id, r.label])),
      folderOrder: config.roots.map(r => r.id),
      rootKinds: Object.fromEntries(config.roots.map(r => [r.id, r.kind])),
      extraSkillRoots: config.roots.filter(r => r.sourceGroup === 'extra-skills').map(r => r.id)
    } };
  }

  async function read(virtual) {
    const file = await resolve(virtual);
    const handle = await fs.open(file.abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== file.stat.ino || stat.dev !== file.stat.dev || stat.size > config.maxFileBytes) throw error('File changed during read. Reload it.', 409);
      const content = await handle.readFile('utf8');
      if (Buffer.byteLength(content, 'utf8') > config.maxFileBytes) throw error('File exceeds the configured size limit.', 413);
      await noSymlinks(file.abs);
      return { file, content, hash: hashText(content) };
    } finally { await handle.close(); }
  }

  async function save(virtual, content, baseHash) {
    const current = await read(virtual);
    if (current.file.readOnly) throw error('This source is read-only.', 403);
    if (Buffer.byteLength(content, 'utf8') > config.maxFileBytes) throw error('Content exceeds the configured size limit.', 413);
    if (baseHash && current.hash !== baseHash) throw error('Il file è cambiato su disco dopo il caricamento. Ricarica prima di salvare.', 409);
    if (current.content === content) return { noChange: true, hash: current.hash };
    const tmp = path.join(path.dirname(current.file.abs), `.cms-${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx', mode: current.file.stat.mode & 0o777 });
      await fs.chmod(tmp, current.file.stat.mode & 0o777);
      const latest = await read(virtual);
      if (latest.hash !== current.hash || latest.file.stat.ino !== current.file.stat.ino || latest.file.stat.dev !== current.file.stat.dev) throw error('File changed during save. Reload it.', 409);
      await fs.rename(tmp, current.file.abs);
    } finally { await fs.unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
    return { noChange: false, hash: hashText(content) };
  }

  return { list, resolve, read, save, publicFile };
}
