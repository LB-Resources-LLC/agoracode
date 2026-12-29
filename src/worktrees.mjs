import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { defaultHome, safePathSegment } from './board.mjs';

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function strictlyInside(parent, target) {
  const relative = path.relative(parent, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function exists(target) {
  return Boolean(lstatSync(target, { throwIfNoEntry: false }));
}

function canonicalDirectory(target, parent) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error('Worktree directory cannot be a symbolic link or junction');
  }
  const resolved = realpathSync.native(target);
  if (!strictlyInside(parent, resolved)) throw new Error('Worktree directory resolves outside its intended parent');
  return resolved;
}

function worktreesRoot(create, homeDir = defaultHome()) {
  const home = path.resolve(homeDir || defaultHome());
  if (create) mkdirSync(home, { recursive: true });
  const canonicalHome = realpathSync.native(home);
  const root = path.join(canonicalHome, 'worktrees');
  if (create) mkdirSync(root, { recursive: true });
  return canonicalDirectory(root, canonicalHome);
}

export function isGitRepo(cwd) {
  const result = git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return result.status === 0 && result.stdout.trim() === 'true';
}

function hasHeadCommit(cwd) {
  const result = git(cwd, ['rev-parse', '--verify', 'HEAD']);
  return result.status === 0 && Boolean(result.stdout.trim());
}

function isRegisteredDetachedWorktree(cwd, target) {
  const result = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (result.status !== 0) return false;
  return result.stdout.split('\0\0').some((record) => {
    const [location, ...fields] = record.split('\0');
    if (!location.startsWith('worktree ') || !fields.includes('detached')) return false;
    const registered = location.slice('worktree '.length);
    return path.relative(registered, target) === '';
  });
}

export function prepareWorkspace({ cwd, swarmId, memberName, isolation = 'inherit', homeDir = defaultHome() }) {
  const inherited = { cwd, worktree: null, branch: null, fallbackReason: null };
  if (isolation !== 'worktree') return inherited;

  const swarm = safePathSegment(swarmId);
  const member = safePathSegment(memberName, 'memberName');
  if (!isGitRepo(cwd)) {
    return { ...inherited, fallbackReason: 'Workspace is not a Git repository; falling back to inherit.' };
  }
  if (!hasHeadCommit(cwd)) {
    return { ...inherited, fallbackReason: 'Git repository has no commits yet (no HEAD); falling back to inherit.' };
  }

  const root = worktreesRoot(true, homeDir);
  const swarmPath = path.join(root, swarm);
  mkdirSync(swarmPath, { recursive: true });
  const swarmDirectory = canonicalDirectory(swarmPath, root);
  const target = path.join(swarmDirectory, member);
  if (exists(target)) {
    const resolved = canonicalDirectory(target, swarmDirectory);
    if (!isRegisteredDetachedWorktree(cwd, resolved)) throw new Error(`Worktree path already exists: ${target}`);
    return { cwd: resolved, worktree: resolved, branch: null, fallbackReason: null };
  }

  const result = git(cwd, ['worktree', 'add', '--detach', '--', target, 'HEAD']);
  if (result.status !== 0) {
    throw new Error(result.error?.message || result.stderr?.trim() || 'Git could not create a detached worktree');
  }
  return { cwd: target, worktree: target, branch: null, fallbackReason: null };
}

export function removeWorktree({ repoCwd, worktree, homeDir = defaultHome() }) {
  if (typeof worktree !== 'string' || !path.isAbsolute(worktree)) return false;
  try {
    const root = worktreesRoot(false, homeDir);
    const stat = lstatSync(worktree, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return false;
    const parentStat = lstatSync(path.dirname(worktree), { throwIfNoEntry: false });
    if (parentStat?.isSymbolicLink()) return false;
    const candidate = canonicalDirectory(worktree, root);
    const requested = path.resolve(worktree);
    if (path.relative(requested, candidate) !== '' && !strictlyInside(root, requested)) return false;
    if (!isRegisteredDetachedWorktree(repoCwd, candidate)) return false;
    return git(repoCwd, ['worktree', 'remove', '--', candidate]).status === 0;
  } catch {
    return false;
  }
}
