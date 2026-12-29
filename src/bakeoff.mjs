import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { pathDirectories } from './executables.mjs';
import { runEvidenceCheck } from './runners.mjs';
import { captureWorktreePatch, diffRepoState, gitOutput, patchArchivePath, resolveBaseSha, withReplayWorktree, worktreeDiff } from './worktrees.mjs';

const digest = (patch) => createHash('sha256').update(patch).digest('hex');
const TEST_CONFIG_BASENAMES = new Set([
  'package.json', '.npmrc', '.yarnrc', '.yarnrc.yml', 'pytest.ini', 'pyproject.toml',
  'conftest.py', 'setup.cfg', 'tox.ini', 'sitecustomize.py', 'usercustomize.py',
  'makefile', 'gnumakefile', 'bunfig.toml', '.babelrc', 'go.work',
]);
const TEST_CONFIG_PATTERNS = [
  /^(?:jest|vitest|babel)\.config\./i,
  /^\.(?:mocharc|yarnrc)/i,
];
const TEST_CONFIG_DIRS = [/(?:^|\/)node_modules\/\.bin(?:\/|$)/i, /(?:^|\/)\.cargo(?:\/|$)/i];

export function isProtectedConfigPath(filePath) {
  const normalized = String(filePath || '').replaceAll('\\', '/');
  if (!normalized) return false;
  if (TEST_CONFIG_DIRS.some((re) => re.test(normalized))) return true;
  const base = normalized.split('/').pop().toLowerCase();
  return TEST_CONFIG_BASENAMES.has(base) || TEST_CONFIG_PATTERNS.some((re) => re.test(base));
}

export function normalizeEvidence(spec = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('Evidence settings must be an object.');
  const setting = (camel, snake) => Object.hasOwn(spec, snake) ? spec[snake] : spec[camel];
  const checkCommand = setting('checkCommand', 'check_command');
  const adversarialCommand = setting('adversarialCommand', 'adversarial_command');
  const frozenTestPaths = setting('frozenTestPaths', 'frozen_test_paths');
  const timeoutMs = setting('timeoutMs', 'timeout_ms');
  const autoFreezeConfigs = setting('autoFreezeConfigs', 'auto_freeze_configs');
  for (const command of [checkCommand, adversarialCommand]) {
    if (command !== undefined && (typeof command !== 'string' || !command.trim() || command.includes('\0'))) {
      throw new Error('Evidence commands must be nonempty shell commands.');
    }
  }
  if (frozenTestPaths !== undefined && (!Array.isArray(frozenTestPaths) || frozenTestPaths.some((entry) =>
    typeof entry !== 'string' || !entry || /[\\:\0]/.test(entry) || entry.split('/').some((part) =>
      !part || part === '.' || part === '..' || part.toLowerCase() === '.git')))) {
    throw new Error('Frozen test paths must be literal repository-relative paths.');
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)) {
    throw new Error('Evidence timeout must be between 1 and 600000 ms.');
  }
  if (autoFreezeConfigs !== undefined && typeof autoFreezeConfigs !== 'boolean') throw new Error('auto_freeze_configs must be a boolean.');
  return { checkCommand, adversarialCommand, frozenTestPaths, timeoutMs, autoFreezeConfigs };
}

export function evidenceFiles(repo, base, evidence) {
  const paths = new Set(evidence.frozenTestPaths ?? []);
  if (evidence.autoFreezeConfigs !== false) {
    const tracked = gitOutput(repo, ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', base]);
    for (const name of tracked.split('\0').filter(Boolean)) {
      if (isProtectedConfigPath(name)) paths.add(name);
    }
  }
  return { paths: [...paths], files: frozenFiles(repo, base, paths), autoFreezeConfigs: evidence.autoFreezeConfigs !== false };
}

export function frozenFiles(repo, base, paths) {
  const files = new Map();
  for (const entry of paths) {
    const result = gitOutput(repo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', base, '--', entry]);
    if (!result) throw new Error(`Frozen test path is missing from the pinned base: ${entry}`);
    for (const record of result.split('\0').filter(Boolean)) {
      const split = record.indexOf('\t');
      const [mode, type, oid] = record.slice(0, split).split(' ');
      if (type !== 'blob' || !['100644', '100755'].includes(mode)) {
        throw new Error(`Frozen test path must consist of regular tracked files: ${entry}`);
      }
      files.set(record.slice(split + 1), oid);
    }
  }
  return files;
}

function restoreFrozen(repo, checkout, files) {
  for (const [name, oid] of files) {
    const target = path.resolve(checkout, name);
    if (!lstatSync(target).isFile() || path.relative(target, realpathSync.native(target)) !== '') {
      throw new Error(`Frozen test copy is redirected: ${name}`);
    }
    const original = gitOutput(repo, ['cat-file', 'blob', oid], { encoding: 'buffer' });
    writeFileSync(target, original);
  }
}

function touchedFrozen(changed, frozenPaths, autoFreezeConfigs = false) {
  return changed.some((file) => {
    if (autoFreezeConfigs && isProtectedConfigPath(file)) return true;
    return frozenPaths.some((frozen) => {
      const candidate = file.toLowerCase();
      const protectedPath = frozen.toLowerCase();
      return candidate === protectedPath || candidate.startsWith(`${protectedPath}/`) || protectedPath.startsWith(`${candidate}/`);
    });
  });
}

function checkResult(patch) {
  return { verdict: 'n/a', exit_code: null, wall_ms: 0, diff_stat: '', tripwire_clean: false, evidence: {},
    ...(patch ? { patch_hash: digest(patch) } : {}) };
}

async function replayAttempt(homeDir, tournament, patch, evidence, { paths, files, autoFreezeConfigs = evidence.autoFreezeConfigs !== false }) {
  const started = Date.now();
  const result = checkResult(patch);
  const { repo_cwd: repo, base_sha: base, snapshot } = tournament;
  result.evidence.artifact = { verdict: patch.length ? 'pass' : 'n/a' };
  const failTamper = () => {
    result.verdict = 'rejected_test_tamper';
    result.evidence.frozen = { verdict: result.verdict };
  };
  try {
    await withReplayWorktree(repo, base, async (checkout, indexDir) => {
      if (patch.length) gitOutput(checkout, ['apply', '--index', '-'], { input: patch });
      const staged = gitOutput(checkout, ['diff', '--cached', '--name-only', '--no-renames', '-z', base]);
      if (touchedFrozen(staged.split('\0').filter(Boolean), paths, autoFreezeConfigs)) return failTamper();
      const before = worktreeDiff(repo, checkout, base, indexDir);
      result.diff_stat = before.diff_stat;
      if (!before.patch.equals(patch)) throw new Error('Evidence checkout does not match the candidate patch.');

      const check = { cwd: checkout, timeoutMs: evidence.timeoutMs, homeDir };
      for (const [kind, command] of [['frozen', evidence.checkCommand], ['adversarial', evidence.adversarialCommand]]) {
        if (!command) continue;
        restoreFrozen(repo, checkout, files);
        const report = await runEvidenceCheck(command, check);
        result.evidence[kind] = report;
        result.verdict = report.verdict;
        result.exit_code = report.exit_code;
        const observed = worktreeDiff(repo, checkout, base, indexDir);
        if (resolveBaseSha(checkout) !== base || !observed.patch.equals(patch)) {
          throw new Error('Replay files changed during evidence checks.');
        }
        if (result.verdict !== 'pass') break;
      }
    });
  } catch (error) {
    result.verdict = 'fail';
    result.error = error.message;
  } finally {
    result.wall_ms = Date.now() - started;
    try { result.tripwire_clean = diffRepoState(repo, snapshot).clean; } catch { /* Fail closed. */ }
    result.evidence.isolation = { verdict: result.tripwire_clean ? 'pass' : 'fail' };
    if (!result.tripwire_clean && result.verdict !== 'rejected_test_tamper') result.verdict = 'fail';
  }
  return result;
}

async function evaluateAttempt(homeDir, swarmId, tournament, attempt, evidence, frozen) {
  let artifact;
  try {
    artifact = captureWorktreePatch(homeDir, swarmId, attempt);
    attempt.patch_path = artifact.patch_path;
    const staged = gitOutput(attempt.path, ['diff', '--cached', '--name-only', '--no-renames', '-z', attempt.base_sha]);
    if (touchedFrozen([...artifact.paths, ...staged.split('\0').filter(Boolean)], frozen.paths, frozen.autoFreezeConfigs ?? evidence.autoFreezeConfigs !== false)) {
      attempt.check_result = { ...checkResult(artifact.patch), verdict: 'rejected_test_tamper',
        diff_stat: artifact.diff_stat, tripwire_clean: diffRepoState(tournament.repo_cwd, tournament.snapshot).clean,
        evidence: { frozen: { verdict: 'rejected_test_tamper' } } };
      return;
    }
    if (artifact.hasIgnoredFiles) throw new Error('Candidate worktree contains ignored files outside its exported patch.');
    attempt.check_result = await replayAttempt(homeDir, tournament, artifact.patch, evidence, frozen);
  } catch (error) {
    attempt.check_result = { ...checkResult(artifact?.patch), verdict: 'fail', error: error.message };
    try { attempt.check_result.tripwire_clean = diffRepoState(tournament.repo_cwd, tournament.snapshot).clean; } catch { /* Fail closed. */ }
  }
}

// Git plumbing can block for seconds on Windows. Keep evidence work off the
// server's event loop so health checks, SSE, and requests for other swarms stay live.
function evidenceWorker(operation, args) {
  return new Promise((resolve, reject) => {
    const workerEnv = { ...process.env };
    const canonicalPath = pathDirectories(process.env).join(path.delimiter);
    if (canonicalPath) workerEnv.PATH = canonicalPath;
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { bakeoffOperation: operation, args },
      env: workerEnv,
      execArgv: [],
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`Bake-off evidence worker exited without a result (code ${code}).`)));
  });
}

export function evaluateInReplay(homeDir, swarmId, tournament, attempt, evidence, frozen) {
  return evidenceWorker('evaluate', [homeDir, swarmId, tournament, attempt, evidence, frozen]);
}

export function verifyInReplay(homeDir, tournament, patch, evidence, frozen) {
  return evidenceWorker('verify', [homeDir, tournament, patch, evidence, frozen]);
}

if (parentPort && workerData?.bakeoffOperation === 'evaluate') {
  const args = workerData.args;
  await evaluateAttempt(...args);
  parentPort.postMessage(args[3]);
} else if (parentPort && workerData?.bakeoffOperation === 'verify') {
  const [homeDir, tournament, patch, evidence, frozen] = workerData.args;
  parentPort.postMessage(await replayAttempt(homeDir, tournament, Buffer.from(patch), evidence, frozen));
}

export function readAttemptPatch(homeDir, swarmId, attempt) {
  const filename = attempt.patch_path ?? attempt.cleanup_patch_path;
  if (!filename) return null;
  const expected = patchArchivePath(homeDir, swarmId, attempt.attempt_id, { cleanup: !attempt.patch_path });
  const stat = lstatSync(filename);
  if (path.relative(filename, expected) || !stat.isFile() || stat.size > 32 * 1024 * 1024 ||
      path.relative(filename, realpathSync.native(filename))) {
    throw new Error('Candidate patch is redirected.');
  }
  const patch = readFileSync(filename);
  if (attempt.check_result?.patch_hash && digest(patch) !== attempt.check_result.patch_hash) {
    throw new Error('Candidate patch differs from its evaluated artifact.');
  }
  return patch;
}

export function blindToken(swarmId, attempt) {
  return attempt.blind_token || `blind_${digest(`${swarmId}:${attempt.attempt_id}`).slice(0, 32)}`;
}

export function bakeoffBlindAliases(manifest) {
  const { swarm_id, bakeoff, attempts } = manifest;
  const ranks = new Map((bakeoff.blind_order ?? []).map((id, index) => [id, index]));
  return attempts.map((attempt) => ({
    member: attempt.member,
    rank: ranks.get(attempt.attempt_id),
    blind_token: blindToken(swarm_id, attempt),
  })).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.blind_token.localeCompare(b.blind_token))
    .map(({ member, blind_token }, index) => ({
      member,
      blind_token,
      candidate: `Candidate ${index < 26 ? String.fromCharCode(65 + index) : index + 1}`,
    }));
}

export function bakeoffReport(homeDir, manifest, { anonymized = false, summary = false } = {}) {
  const { swarm_id, bakeoff, attempts } = manifest;
  const aliases = bakeoffBlindAliases(manifest);
  const byMember = new Map(attempts.map((attempt) => [attempt.member, attempt]));
  const aliasByMember = new Map(aliases.map((alias) => [alias.member, alias]));
  const ordered = anonymized ? aliases.map(({ member }) => byMember.get(member)) : attempts;
  const candidates = ordered.map((attempt) => {
    const { check_result: check, attempt_id, member, cleaned_up_at } = attempt;
    const safeCheck = check && {
      verdict: check.verdict, exit_code: check.exit_code, wall_ms: check.wall_ms,
      diff_stat: check.diff_stat, tripwire_clean: check.tripwire_clean,
      evidence: Object.fromEntries(Object.entries(check.evidence || {}).map(([key, value]) => [key, { verdict: value.verdict }])),
    };
    let patch = null;
    if (!summary) {
      try { patch = readAttemptPatch(homeDir, swarm_id, attempt); } catch { /* A missing or changed archive is unverified. */ }
    }
    return {
      candidate: aliasByMember.get(member).candidate,
      ...(!anonymized && { member, attempt_id, cleaned_up_at, lineage: attempt.lineage ?? null }),
      blind_token: blindToken(swarm_id, attempt),
      mixed_model: attempt.mixed_model === true,
      diff_stat: check?.diff_stat ?? '',
      check_result: anonymized || summary ? safeCheck : check,
      patch_verified: Boolean(check?.verdict !== 'rejected_test_tamper' && check?.patch_hash && (summary || patch)),
      ...(!summary && { patch: patch?.toString('utf8') ?? null }),
    };
  });
  return { swarm_id, anonymized, base_sha: bakeoff.base_sha, tripwire_clean: bakeoff.tripwire_clean === true,
    warning: bakeoff.evidence?.frozenTestPaths?.length ? null : 'No frozen test paths were specified. Freeze independent test files before evaluating.',
    applied: anonymized ? Boolean(bakeoff.applied_attempt_id) : bakeoff.applied_attempt_id ?? null, candidates };
}
