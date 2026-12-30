import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

function githubRepo(remote) {
  const match = /^(?:https:\/\/(?:[^\s/@]+@)?github\.com(?::443)?\/|git@github\.com:|ssh:\/\/(?:git@)?github\.com(?::\d+)?\/)([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
  if (!match || ['.', '..'].includes(match[2])) return null;
  return 'https://github.com/' + match[1] + '/' + match[2];
}

export async function githubFileUrl(absolute) {
  // Starting in the file's directory lets Git resolve nested repositories and submodules.
  async function git(...args) {
    const { stdout } = await run('git', ['--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
      cwd: path.dirname(absolute), timeout: 2000, maxBuffer: 65536,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ALLOW_PROTOCOL: '' },
    });
    return stdout;
  }

  try {
    const tracked = await git('ls-files', '--full-name', '-z', '--error-unmatch', '--', path.basename(absolute));
    const [file, end] = tracked.split('\0');
    if (!file || end !== '' || path.posix.basename(file) !== path.basename(absolute)) return null;
    const remotes = await git('config', '--local', '-z', '--get-regexp', '^remote\\..*\\.url$');
    let repo;
    for (const entry of remotes.split('\0')) {
      const [key, remote] = entry.split('\n');
      const url = githubRepo(remote);
      if (url && (!repo || key === 'remote.origin.url')) repo = url;
    }
    if (!repo) return null;
    const [commit, branch] = (await git('rev-parse', 'HEAD', '--abbrev-ref', 'HEAD')).trim().split('\n');
    const ref = branch === 'HEAD' ? commit : branch;
    return repo + '/blob/' + [ref, file].map(value => value.split('/').map(encodeURIComponent).join('/')).join('/');
  } catch {
    // Missing Git, untracked files and incomplete repositories have no link.
    return null;
  }
}
