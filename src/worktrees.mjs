import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultHome, renameWithRetry, safePathSegment } from './board.mjs';
import { executable } from './executables.mjs';
import { withSwarmLockSync } from './swarm_lock.mjs';

const GIT_EXECUTABLE = executable('git');

function gitEnvironment() {
  const redirected = /^GIT_(?:DIR$|COMMON_DIR$|WORK_TREE$|INDEX_FILE$|OBJECT_DIRECTORY$|ALTERNATE_OBJECT_DIRECTORIES$|NAMESPACE$|CONFIG(?:$|_COUNT$|_PARAMETERS$|_KEY_\d+$|_VALUE_\d+$))/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !redirected.test(key)));
}

function git(cwd, args, options = {}) {
  if (!GIT_EXECUTABLE) return { error: new Error('Git was not found in absolute PATH directories.') };
  return spawnSync(GIT_EXECUTABLE, ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000,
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
  // Consult the repository registry before using the candidate as a Git cwd.
  const result = git(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (result.status !== 0) return false;
  const registered = result.stdout.split('\0\0').some((record) => {
    const [location, ...fields] = record.split('\0');
    if (!location.startsWith('worktree ') || !fields.includes('detached')) return false;
    return path.relative(location.slice('worktree '.length), target) === '';
  });
  if (!registered) return false;

  const marker = path.join(target, '.git');
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return false;
  const contents = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(marker, 'utf8'));
  if (!contents) return false;
  const common = realpathSync.native(gitOutput(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  const registry = path.join(common, 'worktrees');
  const gitdir = path.resolve(target, contents[1]);
  if (path.relative(registry, path.dirname(gitdir)) || !lstatSync(gitdir, { throwIfNoEntry: false })?.isDirectory() ||
      path.relative(gitdir, realpathSync.native(gitdir))) return false;
  const backlink = path.join(gitdir, 'gitdir');
  return Boolean(lstatSync(backlink, { throwIfNoEntry: false })?.isFile() &&
    !path.relative(marker, path.resolve(gitdir, readFileSync(backlink, 'utf8').trim())));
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
  baseSha, freshPath = false, failClosed = false, onCreated }) {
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
  return withSwarmLockSync(homeDir, swarmId, () => {
  const attemptId = randomUUID();
  const target = path.join(swarmDirectory, freshPath ? `${member}-${attemptId}` : member);
  const manifest = readAttemptManifest(homeDir, swarmId);
  const created = !exists(target);
  if (!created) {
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
    attempt_id: attemptId, blind_token: `blind_${randomUUID()}`, member, repo_cwd: cwd, path: target, base_sha: resolvedBase,
    created_at: new Date().toISOString(), patch_path: null, check_result: null, cleaned_up_at: null,
  };
  manifest.attempts.push(attempt);
  try {
    saveAttemptManifest(homeDir, manifest);
  } catch (error) {
    if (created) removeWorktree({ repoCwd: cwd, worktree: target, homeDir });
    throw error;
  }
  if (created) onCreated?.(attempt);
  return { ...inherited, cwd: target, worktree: target, base_sha: resolvedBase, attempt_id: attemptId };
  });
}

export function rollbackWorktrees(homeDir, swarmId, attempts) {
  if (!attempts.length) return;
  withSwarmLockSync(homeDir, swarmId, () => {
    const manifest = readAttemptManifest(homeDir, swarmId);
    for (const attempt of attempts) {
      if (removeWorktree({ repoCwd: attempt.repo_cwd, worktree: attempt.path, homeDir, force: true })) {
        manifest.attempts = manifest.attempts.filter(({ attempt_id }) => attempt_id !== attempt.attempt_id);
      }
    }
    saveAttemptManifest(homeDir, manifest);
  });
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

export function patchArchivePath(homeDir, swarmId, attemptId, { cleanup = false, create = false } = {}) {
  const directory = attemptDirectory(homeDir, swarmId);
  const patches = path.join(directory, 'patches');
  if (create) mkdirSync(patches, { recursive: true });
  return path.join(canonicalDirectory(patches, directory), `${safePathSegment(attemptId, 'attempt ID')}${cleanup ? '.gc' : ''}.patch`);
}

export function worktreeDiff(repoCwd, worktree, base, indexDirectory, { checkIgnored = false } = {}) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) || !isRegisteredDetachedWorktree(repoCwd, worktree)) {
    throw new Error('Cannot inspect an unregistered or redirected worktree');
  }
  const temporary = path.join(indexDirectory, `.index-${randomUUID()}`);
  const options = { env: { ...gitEnvironment(), GIT_INDEX_FILE: temporary } };
  const ignoreConfig = ['-c', 'core.excludesFile='];
  const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', base];
  try {
    gitOutput(worktree, ['read-tree', base], options);
    const hasIgnoredFiles = checkIgnored && Boolean(gitOutput(worktree, [
      ...ignoreConfig, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z',
    ], options));
    gitOutput(worktree, [...ignoreConfig, '-c', 'core.ignoreCase=false', 'add', '-A', '--', '.'], options);
    const patch = gitOutput(worktree, [...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/'], { ...options, encoding: 'buffer' });
    const diffStat = gitOutput(worktree, [...diff, '--stat'], options).trim();
    const paths = gitOutput(worktree, [...diff, '--name-only', '-z'], options).split('\0').filter(Boolean);
    return { patch, diff_stat: diffStat, paths, hasIgnoredFiles };
  } finally {
    for (const file of [temporary, `${temporary}.lock`]) if (exists(file)) rmSync(file);
  }
}

export function captureWorktreePatch(homeDir, swarmId, attempt, { cleanup = false } = {}) {
  const { repo_cwd: repoCwd, path: worktree, base_sha: base } = attempt;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) || !isManagedWorktree({ repoCwd, worktree, homeDir })) {
    throw new Error('Cannot archive an unregistered or redirected attempt worktree');
  }
  const directory = attemptDirectory(homeDir, swarmId);
  if (!strictlyInside(directory, worktree)) throw new Error('Attempt worktree belongs to a different swarm');
  const filename = patchArchivePath(homeDir, swarmId, attempt.attempt_id, { cleanup, create: true });
  const artifact = worktreeDiff(repoCwd, worktree, base, path.dirname(filename), { checkIgnored: true });
  const output = `${filename}.${randomUUID()}.tmp`;
  try {
    writeFileSync(output, artifact.patch, { mode: 0o600, flag: 'wx' });
    renameWithRetry(output, filename);
  } finally {
    if (exists(output)) rmSync(output);
  }
  return { patch_path: filename, ...artifact };
}

export async function withReplayWorktree(repoCwd, base, run) {
  const directory = mkdtempSync(path.join(tmpdir(), 'agoracode-evidence-'));
  const worktree = path.join(realpathSync.native(directory), 'checkout');
  try {
    gitOutput(repoCwd, ['worktree', 'add', '--detach', '--', worktree, base]);
    if (!isRegisteredDetachedWorktree(repoCwd, worktree)) throw new Error('Cannot verify replay worktree registration');
    return await run(worktree, path.dirname(worktree));
  } finally {
    // Git removes the registry entry even if a check made the replay checkout dirty.
    const removed = git(repoCwd, ['worktree', 'remove', '--force', '--', worktree]);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    if (removed.status !== 0 && removed.stderr && !removed.stderr.includes('is not a working tree')) {
      throw new Error('Could not unregister the evidence replay worktree.');
    }
  }
}

export function gcWorktrees(homeDir, { swarmId, force = false, isProtected = () => false } = {}) {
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
    try {
      withSwarmLockSync(homeDir, safePathSegment(id), () => {
        const manifest = readAttemptManifest(homeDir, id);
        const protectedBakeoff = manifest.bakeoff && !manifest.bakeoff.applied_attempt_id && !(swarmId === id && force);
        for (const attempt of manifest.attempts.filter((entry) => !entry.cleaned_up_at)) {
          const result = { swarm_id: id, attempt_id: attempt.attempt_id, removed: false };
          results.push(result);
          if (isProtected(id) || protectedBakeoff) {
            result.reason = protectedBakeoff ? 'Bake-off is unapplied. Target this swarm with force to collect it.' : 'Swarm is active or can still resume';
            continue;
          }
          try {
            const directory = attemptDirectory(homeDir, id);
            if (typeof attempt.path !== 'string' || !path.isAbsolute(attempt.path) || !strictlyInside(directory, attempt.path)) {
              throw new Error('Attempt worktree belongs to a different swarm');
            }
            if (!exists(attempt.path) && force) {
              attempt.cleaned_up_at = new Date().toISOString();
              saveAttemptManifest(homeDir, manifest);
              result.reason = 'Worktree was already absent';
              continue;
            }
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
      });
    } catch (error) {
      if (swarmId) throw error;
      results.push({ swarm_id: id, attempt_id: null, removed: false, reason: error.message });
    }
  }
  return results;
}

export function worktreeCleanupReport(results) {
  const removed = results.filter((row) => row.removed).length;
  return { results, summary: { total: results.length, removed, retained: results.length - removed } };
}
