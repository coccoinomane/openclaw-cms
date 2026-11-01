import os from 'node:os';
import path from 'node:path';

const kinds = new Set(['workspace', 'skill', 'context', 'topic']);
const idPattern = /^[a-zA-Z0-9_-]+$/;

export function expandPath(value, base) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error('Invalid CMS source path.');
  const expanded = value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  return path.resolve(base, expanded);
}

function displayPath(absolute) {
  const home = os.homedir();
  return absolute === home ? '~' : absolute.startsWith(home + path.sep) ? '~/' + path.relative(home, absolute).split(path.sep).join('/') : absolute;
}

function integer(value, fallback, min, max, name) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`Invalid CMS ${name}.`);
  return result;
}

export function normalizeConfig(config = {}, hostConfig = {}, stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), '.openclaw')) {
  const base = expandPath(stateDir, process.cwd());
  const host = config.host ?? '127.0.0.1';
  if (!['127.0.0.1', '::1'].includes(host)) throw new Error('CMS must listen on loopback. Use an authenticated HTTPS tunnel or proxy for remote access.');
  const auth = config.auth ?? {};
  const mode = auth.mode ?? 'basic';
  if (!['basic', 'external'].includes(mode)) throw new Error('Invalid CMS authentication mode.');
  if (auth.users !== undefined && !Array.isArray(auth.users)) throw new Error('CMS auth.users must be an array.');
  const names = new Set();
  const users = mode === 'basic' ? (auth.users ?? []).map((user) => {
    const { username, passwordEnv } = user;
    if (typeof username !== 'string' || !username.trim() || username.length > 128 || /[:\x00-\x1f\x7f-\x9f]/.test(username) || names.has(username)) {
      throw new Error('CMS account usernames must be unique, nonempty and contain no colon or control characters.');
    }
    names.add(username);
    if ((user.password !== undefined) === (passwordEnv !== undefined)) throw new Error('Each CMS account requires either password or passwordEnv.');
    if (passwordEnv !== undefined && (typeof passwordEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(passwordEnv))) throw new Error('Invalid CMS passwordEnv name.');
    const password = passwordEnv === undefined ? user.password : process.env[passwordEnv];
    if (typeof password !== 'string' || !password || password.length > 4096 || /\$\{[^}]+\}/.test(password)) {
      throw new Error('CMS account password is missing, unresolved or too long. Check the configured environment variable.');
    }
    return { username, password };
  }) : [];
  if (mode === 'basic' && users.length === 0) throw new Error('CMS Basic Auth requires at least one configured account.');
  let publicOrigin;
  if (config.publicOrigin !== undefined) {
    const url = new URL(config.publicOrigin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('CMS publicOrigin must be an HTTP(S) origin without a path.');
    publicOrigin = url.origin;
  }
  const roots = new Map();
  function addRoot(root) {
    if (!root || typeof root.id !== 'string' || !idPattern.test(root.id)) throw new Error('Invalid CMS source id.');
    const kind = root.kind ?? 'context';
    if (!kinds.has(kind)) throw new Error('Invalid CMS source kind.');
    if (root.readOnly !== undefined && typeof root.readOnly !== 'boolean') throw new Error('Invalid CMS readOnly setting.');
    if (root.label !== undefined && typeof root.label !== 'string') throw new Error('Invalid CMS source label.');
    const agentType = root.agentType ?? 'auto';
    if (!['auto', 'personal', 'sub-agent'].includes(agentType)) throw new Error('Invalid CMS agentType setting.');
    if (kind !== 'workspace' && agentType !== 'auto') throw new Error('CMS agentType is only valid for workspace roots.');
    const absolute = expandPath(root.path, base);
    const sourceGroup = kind === 'skill' ? (root.sourceGroup ?? roots.get(root.id)?.sourceGroup) : undefined;
    roots.set(root.id, { id: root.id, path: absolute, label: root.label || (sourceGroup === 'extra-skills' ? displayPath(absolute) : root.id), kind, readOnly: root.readOnly ?? false, agentType, sourceGroup });
  }
  if (config.autoDiscover !== undefined && typeof config.autoDiscover !== 'boolean') throw new Error('Invalid CMS autoDiscover setting.');
  if (config.autoDiscover !== false) {
    const defaults = hostConfig.agents?.defaults ?? {};
    const entries = hostConfig.agents?.entries;
    const agents = entries && typeof entries === 'object'
      ? Object.entries(entries).map(([id, agent]) => ({ ...agent, id }))
      : Array.isArray(hostConfig.agents?.list) ? hostConfig.agents.list : [];
    const defaultWorkspace = defaults.workspace || path.join(base, 'workspace');
    if (agents.length === 0) addRoot({ id: 'workspace', path: defaultWorkspace, label: 'Main', kind: 'workspace' });
    for (const agent of agents) {
      const workspace = agent.workspace || (agent.id === 'main' ? defaultWorkspace : path.join(base, `workspace-${agent.id}`));
      addRoot({ id: `agent-${agent.id}`, path: workspace, label: agent.name || agent.id, kind: 'workspace' });
    }
    addRoot({ id: 'skills', path: path.join(base, 'skills'), label: 'Skills', kind: 'skill' });
    for (const [index, dir] of (hostConfig.skills?.load?.extraDirs ?? []).entries()) {
      addRoot({ id: `extra-skills-${index + 1}`, path: dir, kind: 'skill', sourceGroup: 'extra-skills' });
    }
    const sharedDir = hostConfig.plugins?.entries?.['shared-context-prompt']?.config?.dir;
    addRoot({ id: 'shared-context', path: sharedDir || path.join(base, 'shared/context'), label: 'Shared context', kind: 'context' });
    addRoot({ id: 'topics', path: path.join(base, 'topics'), label: 'Topics', kind: 'topic' });
  }
  if (config.roots !== undefined && !Array.isArray(config.roots)) throw new Error('CMS roots must be an array.');
  const explicitIds = new Set();
  for (const root of config.roots ?? []) {
    if (explicitIds.has(root.id)) throw new Error('Duplicate CMS source id.');
    explicitIds.add(root.id);
    addRoot(root);
  }
  if (config.exclude !== undefined && (!Array.isArray(config.exclude) || config.exclude.some(v => typeof v !== 'string'))) throw new Error('CMS exclude must be an array of glob strings.');
  return {
    host,
    port: integer(config.port, 8787, 1, 65535, 'port'),
    auth: { mode, users }, publicOrigin,
    roots: [...roots.values()], exclude: config.exclude ?? [],
    maxFileBytes: integer(config.maxFileBytes, 524288, 1024, 2097152, 'maxFileBytes'),
    maxWalkDepth: integer(config.maxWalkDepth, 8, 1, 20, 'maxWalkDepth')
  };
}
