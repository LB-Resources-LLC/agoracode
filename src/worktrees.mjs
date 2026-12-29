import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultHome, renameWithRetry, safePathSegment } from './board.mjs';

function gitEnvironment() {
  const redirected = /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !redirected.test(key)));
}

function git(cwd, args, options = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024, env: gitEnvironment(), ...options });
}

export function gitOutput(cwd, args, options) {
  const result = git(cwd, args, options);
  if (result.status !== 0) {
    throw new Error(result.error?.message || result.stderr?.toString().trim() || `Git ${args[0]} failed`);
  }
  return result.stdout;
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

export function resolveBaseSha(cwd, ref = 'HEAD') {
  return gitOutput(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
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

export function attemptDirectory(homeDir, swarmId, create = false) {
  const swarm = safePathSegment(swarmId);
  const root = worktreesRoot(create, homeDir);
  const target = path.join(root, swarm);
  if (create) mkdirSync(target, { recursive: true });
  return canonicalDirectory(target, root);
}

export function readAttemptManifest(homeDir, swarmId) {
  try {
    const file = path.join(attemptDirectory(homeDir, swarmId), 'manifest.json');
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Invalid attempt manifest link');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (manifest?.swarm_id !== swarmId || !Array.isArray(manifest.attempts) ||
        manifest.attempts.some((attempt) => typeof attempt?.attempt_id !== 'string')) {
      throw new Error('Invalid attempt manifest');
    }
    return manifest;
  } catch (error) {
    if (error.code === 'ENOENT') return { swarm_id: swarmId, attempts: [] };
    throw error;
  }
}

export function saveAttemptManifest(homeDir, manifest) {
  const file = path.join(attemptDirectory(homeDir, manifest.swarm_id, true), 'manifest.json');
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameWithRetry(temp, file);
  } finally {
    if (exists(temp)) rmSync(temp);
  }
}

export function prepareWorkspace({ cwd, swarmId, memberName, isolation = 'inherit', homeDir = defaultHome(),
  baseSha, freshPath = false, failClosed = false }) {
  const inherited = { cwd, worktree: null, branch: null, fallbackReason: null, base_sha: null };
  if (isolation !== 'worktree') {
    if (failClosed) throw new Error('An isolated Git worktree is required');
    try { inherited.base_sha = resolveBaseSha(cwd, baseSha); } catch { /* Non-Git inherited workspace. */ }
    return inherited;
  }

  safePathSegment(swarmId);
  const member = safePathSegment(memberName, 'memberName');
  let resolvedBase;
  try {
    if (!isGitRepo(cwd)) throw new Error('Workspace is not a Git repository');
    resolvedBase = resolveBaseSha(cwd, baseSha);
  } catch (error) {
    if (failClosed || baseSha !== undefined) throw error;
    const detail = isGitRepo(cwd) ? 'Git repository has no commits yet (no HEAD)' : 'Workspace is not a Git repository';
    return { ...inherited, fallbackReason: `${detail}; falling back to inherit.` };
  }

  const swarmDirectory = attemptDirectory(homeDir, swarmId, true);
  const attemptId = randomUUID();
  const target = path.join(swarmDirectory, freshPath ? `${member}-${attemptId}` : member);
  const manifest = readAttemptManifest(homeDir, swarmId);
  if (exists(target)) {
    if (failClosed || freshPath) throw new Error(`Worktree path already exists: ${target}`);
    const resolved = canonicalDirectory(target, swarmDirectory);
    if (!isRegisteredDetachedWorktree(cwd, resolved)) throw new Error(`Worktree path already exists: ${target}`);
    const existing = manifest.attempts.find((attempt) => attempt.path === resolved && !attempt.cleaned_up_at);
    const existingBase = existing?.base_sha ?? resolveBaseSha(resolved);
    if (baseSha !== undefined && existingBase !== resolvedBase) throw new Error('Existing worktree uses a different base');
    if (existing) return { ...inherited, cwd: resolved, worktree: resolved, base_sha: existingBase, attempt_id: existing.attempt_id };
    resolvedBase = existingBase;
  } else {
    gitOutput(cwd, ['worktree', 'add', '--detach', '--', target, resolvedBase]);
  }

  const attempt = {
    attempt_id: attemptId, member, repo_cwd: cwd, path: target, base_sha: resolvedBase,
    created_at: new Date().toISOString(), patch_path: null, check_result: null, cleaned_up_at: null,
  };
  manifest.attempts.push(attempt);
  try {
    saveAttemptManifest(homeDir, manifest);
  } catch (error) {
    if (freshPath) removeWorktree({ repoCwd: cwd, worktree: target, homeDir });
    throw error;
  }
  return { ...inherited, cwd: target, worktree: target, base_sha: resolvedBase, attempt_id: attemptId };
}

export function isManagedWorktree({ repoCwd, worktree, homeDir = defaultHome() }) {
  if (typeof worktree !== 'string' || !path.isAbsolute(worktree)) return false;
  try {
    const root = worktreesRoot(false, homeDir);
    const requested = path.resolve(worktree);
    if (!strictlyInside(root, requested)) return false;
    for (let part = requested; strictlyInside(root, part); part = path.dirname(part)) {
      if (!lstatSync(part).isDirectory()) return false;
    }
    const candidate = canonicalDirectory(requested, root);
    return path.relative(requested, candidate) === '' && isRegisteredDetachedWorktree(repoCwd, candidate);
  } catch {
    return false;
  }
}

export function removeWorktree({ repoCwd, worktree, homeDir = defaultHome(), force = false }) {
  if (!isManagedWorktree({ repoCwd, worktree, homeDir })) return false;
  return git(repoCwd, ['worktree', 'remove', ...(force === true ? ['--force'] : []), '--', worktree]).status === 0;
}

export function snapshotRepoState(repoRoot) {
  return {
    head: resolveBaseSha(repoRoot),
    status: gitOutput(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  };
}

export function diffRepoState(repoRoot, snapshot) {
  const current = snapshotRepoState(repoRoot);
  return { clean: current.head === snapshot.head && current.status === snapshot.status, ...current };
}

export function captureWorktreePatch(homeDir, swarmId, attempt, { cleanup = false, write = true } = {}) {
  const { repo_cwd: repoCwd, path: worktree, base_sha: base } = attempt;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) || !isManagedWorktree({ repoCwd, worktree, homeDir })) {
    throw new Error('Cannot archive an unregistered or redirected attempt worktree');
  }
  const directory = attemptDirectory(homeDir, swarmId);
  if (!strictlyInside(directory, worktree)) throw new Error('Attempt worktree belongs to a different swarm');
  const patchesPath = path.join(directory, 'patches');
  mkdirSync(patchesPath, { recursive: true });
  const patches = canonicalDirectory(patchesPath, directory);
  const id = safePathSegment(attempt.attempt_id, 'attempt ID');
  const temporary = path.join(patches, `.index-${randomUUID()}`);
  const options = { env: { ...gitEnvironment(), GIT_INDEX_FILE: temporary } };
  const ignoreConfig = ['-c', 'core.excludesFile='];
  const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', base];
  try {
    gitOutput(worktree, ['read-tree', base], options);
    // Check for ignored content when archiving, not when comparing the patch after evidence runs.
    const hasIgnoredFiles = write && Boolean(gitOutput(worktree, [
      ...ignoreConfig, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z',
    ], options));
    gitOutput(worktree, [...ignoreConfig, '-c', 'core.ignoreCase=false', 'add', '-A', '--', '.'], options);
    const patch = gitOutput(worktree, [...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/'], { ...options, encoding: 'buffer' });
    const diffStat = gitOutput(worktree, [...diff, '--stat'], options).trim();
    const paths = gitOutput(worktree, [...diff, '--name-only', '-z'], options).split('\0').filter(Boolean);
    const filename = path.join(patches, `${id}${cleanup ? '.gc' : ''}.patch`);
    if (write) {
      const output = `${filename}.${randomUUID()}.tmp`;
      try {
        writeFileSync(output, patch, { mode: 0o600, flag: 'wx' });
        renameWithRetry(output, filename);
      } finally {
        if (exists(output)) rmSync(output);
      }
    }
    return { patch_path: filename, diff_stat: diffStat, paths, patch, hasIgnoredFiles };
  } finally {
    for (const file of [temporary, `${temporary}.lock`]) if (exists(file)) rmSync(file);
  }
}

export function gcWorktrees(homeDir, { swarmId, force = false, protectedSwarms = new Set() } = {}) {
  if (typeof force !== 'boolean') throw new Error('force must be a boolean');
  let ids;
  try {
    ids = swarmId ? [safePathSegment(swarmId)] : readdirSync(worktreesRoot(false, homeDir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const results = [];
  for (const id of ids) {
    let manifest;
    try {
      manifest = readAttemptManifest(homeDir, id);
    } catch (error) {
      if (swarmId) throw error;
      results.push({ swarm_id: id, attempt_id: null, removed: false, reason: error.message });
      continue;
    }
    for (const attempt of manifest.attempts.filter((entry) => !entry.cleaned_up_at)) {
      const result = { swarm_id: id, attempt_id: attempt.attempt_id, removed: false };
      results.push(result);
      if (protectedSwarms.has(id)) {
        result.reason = 'Swarm is active or can still resume';
        continue;
      }
      try {
        const artifact = captureWorktreePatch(homeDir, id, attempt, { cleanup: true });
        attempt.cleanup_patch_path = artifact.patch_path;
        saveAttemptManifest(homeDir, manifest);
        if (artifact.hasIgnoredFiles && !force) {
          result.reason = 'Ignored files are outside the archive; the worktree was retained';
          continue;
        }
        result.removed = removeWorktree({ repoCwd: attempt.repo_cwd, worktree: attempt.path, homeDir, force });
        if (result.removed) {
          attempt.cleaned_up_at = new Date().toISOString();
          saveAttemptManifest(homeDir, manifest);
        } else result.reason = 'Git retained the worktree';
      } catch (error) {
        result.reason = error.message;
      }
    }
  }
  return results;
}
