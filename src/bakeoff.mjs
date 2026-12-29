import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runEvidenceCheck } from './runners.mjs';
import { captureWorktreePatch, diffRepoState, gitOutput } from './worktrees.mjs';

const digest = (patch) => createHash('sha256').update(patch).digest('hex');

export function normalizeEvidence(spec = {}) {
  const { checkCommand, adversarialCommand, frozenTestPaths, timeoutMs } = spec;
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
  return { checkCommand, adversarialCommand, frozenTestPaths, timeoutMs };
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

function restoreFrozen(attempt, files) {
  for (const [name, oid] of files) {
    const target = path.resolve(attempt.path, name);
    if (!lstatSync(target).isFile() || path.relative(target, realpathSync.native(target)) !== '') {
      throw new Error(`Frozen test copy is redirected: ${name}`);
    }
    const original = gitOutput(attempt.repo_cwd, ['cat-file', 'blob', oid], { encoding: 'buffer' });
    writeFileSync(target, original);
  }
}

function touchedFrozen(changed, frozenPaths) {
  return changed.some((file) => frozenPaths.some((frozen) => {
    const candidate = file.toLowerCase();
    const protectedPath = frozen.toLowerCase();
    return candidate === protectedPath || candidate.startsWith(`${protectedPath}/`) || protectedPath.startsWith(`${candidate}/`);
  }));
}

export async function evaluateAttempt(homeDir, swarmId, tournament, attempt, evidence, files) {
  const started = Date.now();
  const result = { verdict: 'n/a', exit_code: null, wall_ms: 0, diff_stat: '', tripwire_clean: false, evidence: {} };
  attempt.check_result = result;
  try {
    const artifact = captureWorktreePatch(homeDir, swarmId, attempt);
    attempt.patch_path = artifact.patch_path;
    result.diff_stat = artifact.diff_stat;
    result.patch_hash = digest(artifact.patch);
    result.evidence.artifact = { verdict: artifact.patch.length ? 'pass' : 'n/a' };

    const staged = gitOutput(attempt.path, ['diff', '--cached', '--name-only', '--no-renames', '-z', attempt.base_sha]);
    if (touchedFrozen([...artifact.paths, ...staged.split('\0').filter(Boolean)], evidence.frozenTestPaths)) {
      result.verdict = 'rejected_test_tamper';
      result.evidence.frozen = { verdict: result.verdict };
      return;
    }
    if (artifact.hasIgnoredFiles) throw new Error('Candidate worktree contains ignored files outside its exported patch.');

    restoreFrozen(attempt, files);
    const check = { cwd: attempt.path, timeoutMs: evidence.timeoutMs, homeDir };
    if (evidence.checkCommand) {
      result.evidence.frozen = await runEvidenceCheck(evidence.checkCommand, check);
      result.verdict = result.evidence.frozen.verdict;
      result.exit_code = result.evidence.frozen.exit_code;
    }
    if (result.verdict === 'pass' && evidence.adversarialCommand) {
      restoreFrozen(attempt, files);
      result.evidence.adversarial = await runEvidenceCheck(evidence.adversarialCommand, check);
      result.verdict = result.evidence.adversarial.verdict;
      result.exit_code = result.evidence.adversarial.exit_code;
    }
    const observed = captureWorktreePatch(homeDir, swarmId, attempt, { write: false });
    if (!observed.patch.equals(artifact.patch)) throw new Error('Candidate files changed during evidence checks.');
  } catch (error) {
    result.verdict = 'fail';
    result.error = error.message;
  } finally {
    result.wall_ms = Date.now() - started;
    try { result.tripwire_clean = diffRepoState(tournament.repo_cwd, tournament.snapshot).clean; } catch { /* Fail closed. */ }
    result.evidence.isolation = { verdict: result.tripwire_clean ? 'pass' : 'fail' };
    if (!result.tripwire_clean && result.verdict !== 'rejected_test_tamper') result.verdict = 'fail';
  }
}

export function readAttemptPatch(attempt) {
  const filename = attempt.patch_path ?? attempt.cleanup_patch_path;
  if (!filename) return null;
  if (!lstatSync(filename).isFile() || path.relative(filename, realpathSync.native(filename)) !== '') {
    throw new Error('Candidate patch is redirected.');
  }
  const patch = readFileSync(filename);
  if (attempt.check_result?.patch_hash && digest(patch) !== attempt.check_result.patch_hash) {
    throw new Error('Candidate patch differs from its evaluated artifact.');
  }
  return patch;
}

export function bakeoffReport(manifest, { anonymized = false } = {}) {
  const { swarm_id, bakeoff, attempts } = manifest;
  const byId = new Map(attempts.map((attempt) => [attempt.attempt_id, attempt]));
  const ordered = anonymized ? (bakeoff.blind_order ?? [...byId.keys()].sort()).map((id) => byId.get(id)) : attempts;
  const candidates = ordered.map((attempt, index) => {
    const { check_result: check, attempt_id, member, cleaned_up_at } = attempt;
    const safeCheck = check && {
      verdict: check.verdict, exit_code: check.exit_code, wall_ms: check.wall_ms,
      diff_stat: check.diff_stat, tripwire_clean: check.tripwire_clean,
      evidence: Object.fromEntries(Object.entries(check.evidence).map(([key, value]) => [key, { verdict: value.verdict }])),
    };
    return {
      attempt_id,
      ...(anonymized ? { candidate: `Candidate ${index < 26 ? String.fromCharCode(65 + index) : index + 1}` }
        : { member, cleaned_up_at }),
      check_result: anonymized ? safeCheck : check,
      patch_verified: Boolean(check?.patch_hash),
      patch: readAttemptPatch(attempt)?.toString('utf8') ?? null,
    };
  });
  return { swarm_id, base_sha: bakeoff.base_sha, applied: anonymized ? Boolean(bakeoff.applied_attempt_id) : bakeoff.applied_attempt_id ?? null, candidates };
}
