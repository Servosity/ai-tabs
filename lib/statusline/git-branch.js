const fs = require('fs/promises');
const path = require('path');

/**
 * Cached, non-blocking git branch lookup. Returns the last known branch
 * immediately (null before the first read resolves) and refreshes in the
 * background at most once per TTL per cwd — the statusline tick must never
 * wait for it.
 *
 * The branch is read from .git/HEAD, not by running git. Git for Windows is a
 * launcher that starts the real git.exe: when that was slow to start, the
 * timeout killed only the launcher and the other one stayed for good.
 */

const TTL_MS = 10_000;
const BRANCH_REF = /^ref: refs\/heads\/(.+)$/;
const GITDIR_FILE = /^gitdir: (.+)$/;
const cache = new Map(); // cwd → { branch, at, pending }

const readTrimmed = async (file) => (await fs.readFile(file, 'utf8')).trim();

/** The git folder of the repo dir is in, or null. */
async function gitDirOf(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const dotGit = path.join(at, '.git');
    const stat = await fs.stat(dotGit).catch(() => null);
    if (stat && stat.isDirectory()) return dotGit;
    if (stat) { // a worktree or submodule: a file that names the folder
      const link = GITDIR_FILE.exec(await readTrimmed(dotGit));
      return link ? path.resolve(at, link[1]) : null;
    }
    if (path.dirname(at) === at) return null;
  }
}

/** The branch checked out in cwd; null when detached or not in a repo. */
async function readBranch(cwd) {
  try {
    const gitDir = await gitDirOf(cwd);
    const ref = gitDir && BRANCH_REF.exec(await readTrimmed(path.join(gitDir, 'HEAD')));
    return ref ? ref[1] : null;
  } catch {
    return null; // unreadable or mid-write: the next refresh tries again
  }
}

function getBranch(cwd) {
  if (!cwd) return null;
  const now = Date.now();
  let entry = cache.get(cwd);
  if (entry && (entry.pending || now - entry.at < TTL_MS)) return entry.branch;
  if (!entry) {
    entry = { branch: null, at: 0, pending: false };
    cache.set(cwd, entry);
  }
  entry.pending = true;
  readBranch(cwd).then((branch) => {
    entry.branch = branch;
    entry.at = Date.now();
    entry.pending = false;
  });
  return entry.branch;
}

module.exports = { getBranch, readBranch };
