import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startServer } from '../src/server.mjs';
import { SwarmStore } from '../src/board.mjs';
import { SwarmEngine } from '../src/swarm_engine.mjs';
import { executeToolCall, MCP_TOOLS } from '../src/mcp_server.mjs';
import { updateProviderConfig } from '../src/provider_config.mjs';
import { limitAgyPrompt, runEvidenceCheck, runProviderTurn, subscriptionEnv, windowsArgumentLength } from '../src/runners.mjs';
import { codexMcpArgs, resolveWorkerMcp, withClaudeMcpConfig } from '../src/worker_mcp.mjs';
import { diffRepoState, gcWorktrees, isManagedWorktree, prepareWorkspace, readAttemptManifest, removeWorktree, saveAttemptManifest, snapshotRepoState } from '../src/worktrees.mjs';
import { buildBlindIdentityMap } from '../ui/board-presentation.js';

delete process.env.CROSS_SWARM_DEPTH;

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'agora-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home: path.join(root, 'home with spaces') };
}

function setFixtureEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

const exec = promisify(execFile);

function nodeCommand(filename) {
  return `"${process.execPath}" "${filename}"`;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repoFixture(t) {
  const { root, home } = fixture(t);
  const repo = path.join(root, 'main checkout');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(repo, 'accept.cjs'), [
    'const fs = require("node:fs");',
    'fs.mkdirSync("__pycache__", { recursive: true });',
    'fs.writeFileSync("__pycache__/fixture.pyc", "generated during evidence");',
  ].join('\n'));
  writeFileSync(path.join(repo, 'review check.cjs'), 'process.exit(0);\n');
  writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n');
  writeFileSync(path.join(repo, '.gitignore'), '*.local\n__pycache__/\nnode_modules/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Fixture');
  return { repo, home };
}

test('control routes require the token or exact browser origin and creation replays once', async (t) => {
  const { home } = fixture(t);
  const engine = new SwarmEngine({ homeDir: home });
  const { server, url, token } = await startServer(engine, { port: 0 });
  t.after(() => { engine.shutdown(); server.close(); });
  const post = (route, headers = {}, body = {}) => fetch(`${url}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  for (const route of ['/api/swarms', '/api/bakeoffs', '/api/gc', '/api/providers/example/test', '/api//swarms/safe/control']) {
    assert.equal((await post(route)).status, 403, route);
  }
  assert.equal((await post('/api/swarms', { Origin: url })).status, 403);
  const spec = { use_mock: true, auto_start: false, idempotency_key: 'retry' };
  const replies = await Promise.all([
    post('/api/swarms', { 'X-Cross-Swarm-Token': token }, spec),
    post('/api/swarms', { Origin: url, 'Sec-Fetch-Site': 'same-origin' }, spec),
  ]);
  assert.deepEqual(replies.map((reply) => reply.status), [201, 201]);
  const [first, second] = await Promise.all(replies.map((reply) => reply.json()));
  assert.equal(first.swarm.id, second.swarm.id);
  assert.equal(engine.listSwarms().length, 1);
  const headers = { 'X-Cross-Swarm-Token': token };
  assert.equal((await post('/api/gc', headers, { force: 'true' })).status, 400);
  assert.equal((await post(`/api/swarms/${first.swarm.id}/bakeoff/apply`, headers, { attempt_id: [] })).status, 400);
});

test('nested CLI and MCP mutations fail before touching storage', async (t) => {
  const { home } = fixture(t);
  const env = { ...process.env, CROSS_SWARM_DEPTH: '1' };
  for (const args of [['run', '--goal', 'fixture'], ['gc'], ['bakeoff', 'fixture', '--apply', 'winner']]) {
    assert.throws(() => execFileSync(process.execPath, ['src/cli.mjs', ...args, '--home', home],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }), /recursion prevented/i);
  }
  const previous = process.env.CROSS_SWARM_DEPTH;
  process.env.CROSS_SWARM_DEPTH = '1';
  try {
    for (const name of ['xswarm_create', 'xswarm_add_member', 'xswarm_control', 'xswarm_post', 'xswarm_gc']) {
      await assert.rejects(executeToolCall(null, name, {}, { useDaemonProxy: true }), /recursion prevented/i);
    }
    for (const action of ['create', 'evaluate', 'apply']) {
      await assert.rejects(executeToolCall(null, 'xswarm_bakeoff', { action }, { useDaemonProxy: true }), /recursion prevented/i);
    }
  } finally {
    if (previous === undefined) delete process.env.CROSS_SWARM_DEPTH;
    else process.env.CROSS_SWARM_DEPTH = previous;
  }
  assert.equal(existsSync(home), false);
});

test('sealed workers advance over their own posts and receive hidden peer posts once on reveal', async (t) => {
  const { home, root } = fixture(t);
  const prompts = [];
  const engine = new SwarmEngine({ homeDir: home, runProviderTurn: async ({ prompt }) => {
    prompts.push(JSON.parse(prompt.split('\n').at(-1)));
    return { ok: true, text: '[noop]' };
  } });
  t.after(() => engine.shutdown());
  const { id } = engine.createSwarm({ cwd: root, sealed: true, use_mock: true, auto_start: false,
    members: [{ name: 'alpha' }, { name: 'beta' }] });
  const idle = () => engine.waitForUpdate(id, { waitForIdle: true, timeoutMs: 2000 });
  engine.postMessage(id, { text: '@alpha kickoff' });
  await idle();
  engine.postMessage(id, { agent: 'beta', text: 'A @alpha hidden?' });
  engine.postMessage(id, { agent: 'alpha', text: 'B own' });
  const long = `C @alpha ${'review detail '.repeat(280)}end`;
  engine.postMessage(id, { agent: 'beta', text: long });
  assert.equal(prompts.length, 1);
  engine.retryMember(id, 'alpha');
  await idle();
  assert.deepEqual(prompts[1].posts, []);
  assert.deepEqual(prompts[1].questions, []);
  engine.revealSwarm(id);
  await idle();
  engine.revealSwarm(id);
  assert.deepEqual(prompts.filter(({ self }) => self[0] === 'alpha').flatMap(({ posts }) => posts.map(([seq]) => seq)), [1, 2, 4]);
  assert.equal(prompts.flatMap(({ posts }) => posts).find(([seq]) => seq === 4)[3], long);

  const oversized = `D @alpha ${'full review detail '.repeat(1100)}end`;
  const next = 'E @alpha after';
  engine.postMessage(id, { agent: 'beta', text: oversized });
  engine.postMessage(id, { agent: 'beta', text: next });
  await idle();
  const delivered = prompts.filter(({ self }) => self[0] === 'alpha').flatMap(({ posts }) => posts);
  assert.equal(delivered.filter(([seq]) => seq === 5).map(([, , , text]) =>
    text.replace(/^\[continued\] /, '').replace(/ \[continues\]$/, '')).join(''), oversized);
  assert.deepEqual(delivered.at(-1), [6, 'beta', 'main', next]);
  assert.deepEqual(engine.store.loadMembers(id).members.alpha.delivered_seqs, [1, 3, 2, 4, 5, 6]);
  engine.switchModel(id, 'alpha', { tier: 'sol-high', wake: true });
  await idle();
  const afterSwitch = prompts.filter(({ self }) => self[0] === 'alpha').at(-1);
  assert.ok(afterSwitch.posts.some(([seq]) => seq === 6));
  assert.ok(afterSwitch.posts.every(([, agent]) => agent !== 'alpha'));
});

test('GC archives dirty work, preserves detached-worktree safety and records cleanup', (t) => {
  const { repo, home } = repoFixture(t);
  const snapshot = snapshotRepoState(repo);
  const settings = { cwd: repo, homeDir: home, swarmId: 'fixture', memberName: 'entrant', isolation: 'worktree', failClosed: true, freshPath: true };
  const first = prepareWorkspace(settings);
  const second = prepareWorkspace(settings);
  assert.notEqual(first.worktree, second.worktree);
  assert.equal(first.base_sha, snapshot.head);
  writeFileSync(path.join(first.worktree, 'new.txt'), 'archive me\n');
  const dependency = path.join(first.worktree, 'node_modules', 'fixture.txt');
  mkdirSync(path.dirname(dependency));
  writeFileSync(dependency, 'ignored fixture\n');
  const link = path.join(path.dirname(first.worktree), 'link');
  symlinkSync(first.worktree, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(removeWorktree({ repoCwd: repo, homeDir: home, worktree: link, force: true }), false);
  const retained = gcWorktrees(home, { swarmId: 'fixture' }).find((row) => row.attempt_id === first.attempt_id);
  assert.equal(retained.removed, false);
  assert.match(retained.reason, /ignored files/i);
  assert.equal(existsSync(dependency), true);
  const collected = JSON.parse(execFileSync(process.execPath, [
    'src/cli.mjs', 'gc', '--swarm', 'fixture', '--force', '--json', '--no-daemon', '--home', home,
  ], { encoding: 'utf8' }));
  assert.equal(collected.attempts.find((row) => row.attempt_id === first.attempt_id).removed, true);
  assert.equal(existsSync(first.worktree), false);
  const entry = readAttemptManifest(home, 'fixture').attempts[0];
  assert.ok(entry.cleaned_up_at);
  const archive = readFileSync(entry.cleanup_patch_path, 'utf8');
  assert.match(archive, /archive me/);
  assert.doesNotMatch(archive, /node_modules/);
  assert.equal(diffRepoState(repo, snapshot).clean, true);
  writeFileSync(path.join(repo, 'parent.txt'), 'changed');
  assert.equal(diffRepoState(repo, snapshot).clean, false);
});

test('bake-off accepts generated caches and applies the blind CLI winner including globally excluded files', async (t) => {
  const { repo, home } = repoFixture(t);
  const globalExcludes = path.join(path.dirname(repo), 'fixture global excludes');
  writeFileSync(globalExcludes, '*.global\n');
  git(repo, 'config', 'core.excludesFile', globalExcludes);
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const swarm = engine.createBakeoff({ cwd: repo, use_mock: true, auto_start: false,
    members: [{ name: 'red' }, { name: 'blue' }], frozenTestPaths: ['accept.cjs'],
    checkCommand: 'node accept.cjs', adversarialCommand: 'node --check "review check.cjs"' });
  writeFileSync(path.join(swarm.members.red.cwd, 'accept.cjs'), 'process.exit(1);\n');
  writeFileSync(path.join(swarm.members.blue.cwd, 'added.txt'), 'candidate patch\n');
  writeFileSync(path.join(swarm.members.blue.cwd, 'candidate.global'), 'include globally excluded fixture\n');
  assert.equal(git(swarm.members.blue.cwd, 'check-ignore', 'candidate.global'), 'candidate.global');
  const report = await engine.evaluateBakeoff(swarm.id);
  assert.deepEqual(report.candidates.map((entry) => entry.check_result.verdict), ['rejected_test_tamper', 'pass']);
  assert.equal(report.candidates[1].check_result.evidence.adversarial.verdict, 'pass');
  assert.equal(existsSync(path.join(swarm.members.blue.cwd, '__pycache__', 'fixture.pyc')), false);
  assert.equal((await engine.evaluateBakeoff(swarm.id)).candidates[1].check_result.verdict, 'pass');
  const bakeoff = (...args) => JSON.parse(execFileSync(process.execPath, [
    'src/cli.mjs', 'bakeoff', swarm.id, '--json', '--no-daemon', '--home', home, ...args,
  ], { encoding: 'utf8' }));
  const blind = bakeoff('--anonymize');
  assert.deepEqual(blind.candidates.map((entry) => entry.candidate), ['Candidate A', 'Candidate B']);
  const manifest = readAttemptManifest(home, swarm.id);
  assert.deepEqual(blind.candidates.map(({ blind_token }) => blind_token), manifest.bakeoff.blind_order.map((id) =>
    manifest.attempts.find(({ attempt_id }) => attempt_id === id).blind_token));
  assert.equal(JSON.stringify(blind).includes('attempt_id'), false);
  assert.deepEqual(engine.getBakeoffReport(swarm.id, { anonymized: true }), blind);
  const winningEntry = blind.candidates.find(({ check_result }) => check_result.verdict === 'pass');
  assert.equal(Object.hasOwn(winningEntry, 'member'), false);
  assert.match(winningEntry.patch, /candidate patch/);
  assert.match(winningEntry.patch, /candidate\.global/);
  assert.doesNotMatch(winningEntry.patch, /__pycache__/);
  const winner = winningEntry.blind_token;
  writeFileSync(path.join(repo, 'dirty.txt'), 'dirty');
  await assert.rejects(() => engine.applyBakeoffWinner(swarm.id, { blind_token: winner }), /clean/);
  rmSync(path.join(repo, 'dirty.txt'));
  const applied = bakeoff('--apply', winner);
  assert.equal(applied.applied, true);
  assert.equal(JSON.stringify(applied).includes('attempt_id'), false);
  assert.equal(readFileSync(path.join(repo, 'added.txt'), 'utf8'), 'candidate patch\n');
  assert.equal(readFileSync(path.join(repo, 'candidate.global'), 'utf8'), 'include globally excluded fixture\n');
});

test('bake-off rejects a historical base and protects unevaluated work until targeted force GC', async (t) => {
  const { repo, home } = repoFixture(t);
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const base = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'tracked.txt'), 'second revision\n');
  git(repo, 'commit', '-qam', 'Advance fixture');
  const spec = { cwd: repo, use_mock: true, auto_start: false, members: [{ name: 'red' }] };
  assert.throws(() => engine.createBakeoff({ ...spec, base_sha: base }), /current HEAD/);
  const swarm = engine.createBakeoff(spec);
  writeFileSync(path.join(swarm.members.red.cwd, 'added.txt'), 'pending candidate\n');
  const worktrees = path.join(home, 'worktrees');
  mkdirSync(path.join(worktrees, 'bad name'));
  mkdirSync(path.join(worktrees, 'broken'));
  writeFileSync(path.join(worktrees, 'broken', 'manifest.json'), '{');
  const collected = engine.gcWorktrees({ force: true });
  assert.equal(collected.filter(({ attempt_id }) => attempt_id === null).length, 2);
  assert.equal(collected.find(({ swarm_id }) => swarm_id === swarm.id).removed, false);
  assert.equal(engine.gcWorktrees({ swarmId: swarm.id, force: true })[0].removed, true);
  const [candidate] = engine.getBakeoffReport(swarm.id, { anonymized: true }).candidates;
  assert.equal(candidate.check_result, null);
  assert.equal(candidate.patch_verified, false);
  assert.match(candidate.patch, /pending candidate/);
  await assert.rejects(() => engine.applyBakeoffWinner(swarm.id, { blind_token: candidate.blind_token }), /passing candidate/);
});

test('frozen paths protect deletions, renames and case changes, and preexisting ignored files fail evidence', async (t) => {
  const { repo, home } = repoFixture(t);
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const members = ['deleted', 'renamed', 'casechange', 'ignored'].map((name) => ({ name }));
  const swarm = engine.createBakeoff({ cwd: repo, use_mock: true, auto_start: false, members,
    frozenTestPaths: ['accept.cjs'], checkCommand: 'node accept.cjs' });
  rmSync(path.join(swarm.members.deleted.cwd, 'accept.cjs'));
  renameSync(path.join(swarm.members.renamed.cwd, 'accept.cjs'), path.join(swarm.members.renamed.cwd, 'renamed.cjs'));
  const caseDir = swarm.members.casechange.cwd;
  renameSync(path.join(caseDir, 'accept.cjs'), path.join(caseDir, 'case-intermediate.cjs'));
  renameSync(path.join(caseDir, 'case-intermediate.cjs'), path.join(caseDir, 'ACCEPT.cjs'));
  writeFileSync(path.join(swarm.members.ignored.cwd, 'scratch.local'), 'local fixture');
  const { candidates } = await engine.evaluateBakeoff(swarm.id, { frozenTestPaths: [] });
  assert.deepEqual(candidates.map(({ check_result }) => check_result.verdict),
    ['rejected_test_tamper', 'rejected_test_tamper', 'rejected_test_tamper', 'fail']);
  assert.match(candidates[3].check_result.error, /ignored files/);
});

test('MCP profile rendering isolates Claude and Codex and rejects unsupported choices', async (t) => {
  const { home } = fixture(t);
  mkdirSync(home);
  const target = path.join(home, 'xswarm-fixture');
  const alias = path.join(home, 'tool alias');
  mkdirSync(target);
  writeFileSync(path.join(target, 'launcher.mjs'), '');
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(path.join(home, 'worker-mcp.json'), JSON.stringify({ profiles: {
    docs: { command: 'node', args: ['with space', 'path\\name', '"quoted"'], env: ['MCP_FIXTURE_SECRET'], read_safe: true },
    red: { command: 'node', args: ['mcp_server.mjs'] }, alias: { command: 'node', args: [path.join(alias, 'launcher.mjs')] },
    unsafe: { command: 'node', env: ['Aws_fixture'] },
  } }));
  const options = { homeDir: home, mode: 'write', source: { MCP_FIXTURE_SECRET: 'fixture-value' } };
  const { servers, secretNames } = resolveWorkerMcp({ ...options, provider: 'claude', allowMcp: ['docs'] });
  assert.deepEqual(Object.keys(servers), ['docs']);
  assert.ok(secretNames.has('MCP_FIXTURE_SECRET'));
  let file;
  await withClaudeMcpConfig('write', servers, (args) => {
    file = args[args.indexOf('--mcp-config') + 1];
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args[args.indexOf('--allowedTools') + 1].includes('mcp__docs__*'));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).mcpServers.docs.env, {
      CROSS_SWARM_DEPTH: '1', MCP_FIXTURE_SECRET: 'fixture-value',
    });
  });
  assert.equal(existsSync(file), false);
  await withClaudeMcpConfig('read', servers, (args) => {
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__docs__*');
  });
  assert.ok(codexMcpArgs({}).includes('mcp_servers={}'));
  assert.ok(codexMcpArgs(servers).includes('--ignore-user-config'));
  assert.ok(codexMcpArgs(servers, { windowsSandbox: 'elevated' }).includes('windows.sandbox="elevated"'));
  assert.ok(codexMcpArgs(servers).includes('mcp_servers.docs.command="node"'));
  assert.ok(codexMcpArgs(servers).includes('mcp_servers.docs.env={CROSS_SWARM_DEPTH="1",MCP_FIXTURE_SECRET="fixture-value"}'));
  await assert.rejects(withClaudeMcpConfig('read', {}, (args) => {
    file = args[args.indexOf('--mcp-config') + 1];
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: {} });
    throw new Error('fixture startup failure');
  }), /fixture startup failure/);
  assert.equal(existsSync(file), false);
  for (const provider of ['agy', 'gemini', 'grok', 'opencode']) {
    assert.throws(() => resolveWorkerMcp({ ...options, provider, allowMcp: ['docs'] }), /unsupported/);
  }
  for (const [id, pattern] of [['red', /recursive/i], ['alias', /recursive/i], ['unsafe', /blocked/], ['other', /missing/]]) {
    assert.throws(() => resolveWorkerMcp({ ...options, provider: 'codex', allowMcp: [id] }), pattern);
  }
});

test('spawned custom and read-only Codex workers receive depth and no profile secrets', async (t) => {
  const { home } = fixture(t);
  mkdirSync(home);
  const launcher = path.join(home, 'fixture codex.mjs');
  writeFileSync(path.join(home, 'worker-mcp.json'), JSON.stringify({ profiles: {
    docs: { command: process.execPath, args: ['path with spaces', '"quoted"'], env: ['MCP_FIXTURE_SECRET'], read_safe: true },
  } }));
  writeFileSync(launcher, `const text = JSON.stringify({
    args: process.argv.slice(2), depth: process.env.CROSS_SWARM_DEPTH, secret: Boolean(process.env.MCP_FIXTURE_SECRET),
  });
  if (process.argv[2] === 'exec') {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  } else console.log(text);`);
  setFixtureEnv(t, { CROSS_SWARM_CODEX_JS: launcher, MCP_FIXTURE_SECRET: 'fixture-value' });
  updateProviderConfig(home, 'fixture', { type: 'cli', command: process.execPath, args: [launcher], model: 'fixture', mode: 'read' });
  for (const provider of ['fixture', 'codex']) {
    const result = await runProviderTurn({ homeDir: home, cwd: home, provider, mode: 'read', prompt: 'fixture',
      ...(provider === 'codex' ? { allowMcp: ['docs'] } : {}) });
    assert.equal(result.ok, true, result.error);
    const launched = JSON.parse(result.text);
    assert.equal(launched.depth, '1');
    assert.equal(launched.secret, false);
    if (provider === 'codex') {
      assert.ok(launched.args.includes('--ignore-user-config'));
      assert.equal(launched.args[launched.args.indexOf('-s') + 1], 'read-only');
      assert.ok(launched.args.includes(`mcp_servers.docs.args=${JSON.stringify(['path with spaces', '"quoted"'])}`));
    }
  }
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const { id } = engine.createSwarm({ cwd: home, auto_start: false,
    members: [{ name: 'reader', tier: 'sol-high', mode: 'read', allow_mcp: ['docs'] }] });
  assert.throws(() => engine.switchModel(id, 'reader', { provider: 'gemini' }), /unsupported/);
});

test('direct CLI runs a spec and attaches by cursor, reports and collects worktrees', (t) => {
  const { root, home } = fixture(t);
  const file = path.join(root, 'spec with spaces.json');
  writeFileSync(file, JSON.stringify({ cwd: root, use_mock: true, pattern: 'focused', idempotency_key: 'cli-spec' }));
  const cli = (...args) => execFileSync(process.execPath, ['src/cli.mjs', ...args, '--home', home], { encoding: 'utf8' });
  const output = cli('run', file, '--no-daemon', '--watch', '--jsonl').trim().split('\n').map(JSON.parse);
  assert.ok(output.some((row) => row.type === 'message'));
  const id = output[0].id;
  const attached = cli('attach', id, '--follow', '--jsonl').trim().split('\n').map(JSON.parse);
  assert.deepEqual(attached, output.filter((row) => row.type === 'message'));
  assert.deepEqual(JSON.parse(cli('attach', id, '--since', '1', '--json')).messages.map(({ seq }) => seq), attached.slice(1).map(({ seq }) => seq));
  assert.deepEqual(JSON.parse(cli('gc', '--swarm', id, '--force', '--json')).summary, { total: 0, removed: 0, retained: 0 });
  assert.throws(() => execFileSync(process.execPath, ['src/cli.mjs', 'bakeoff', id, '--json', '--home', home],
    { stdio: ['ignore', 'pipe', 'pipe'] }), /not found/);
});

test('direct CLI reuses an authenticated daemon and drains the final cursor on a replay', async (t) => {
  const { root, home } = fixture(t);
  const engine = new SwarmEngine({ homeDir: home });
  const { server } = await startServer(engine, { port: 0, registerDaemon: true });
  t.after(() => { engine.shutdown(); server.close(); });
  const file = path.join(root, 'daemon spec.json');
  writeFileSync(file, JSON.stringify({ cwd: root, use_mock: true, pattern: 'focused', idempotency_key: 'daemon-spec' }));
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['src/cli.mjs', ...args, '--home', home],
      { timeout: 15_000 });
    return stdout.trim().split('\n').map(JSON.parse);
  };
  const initial = await cli('run', file, '--watch', '--jsonl');
  const replay = await cli('run', file, '--watch', '--jsonl');
  const id = initial[0].id;
  assert.equal(engine.listSwarms().length, 1);
  assert.equal(engine.listSwarms()[0].id, id);
  assert.deepEqual(replay, initial);
  const attached = await cli('attach', id, '--follow', '--jsonl');
  assert.deepEqual(attached, initial.filter(({ type }) => type === 'message'));
  assert.ok(attached.length > 1);
});

test('Git plumbing pins an absolute executable and disables checkout hooks and fsmonitor', async (t) => {
  const { root } = fixture(t);
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const { spawnSync } = childProcess;
    childProcess.spawnSync = (file, args, opts) => {
      console.log(JSON.stringify({ file, args, cwd: opts.cwd }));
      return spawnSync(file, args, opts);
    };
    syncBuiltinESMExports();
    process.env.PATH = ['.', 'relative-bin', process.env.PATH].join(path.delimiter);
    const { gitOutput } = await import('./src/worktrees.mjs');
    gitOutput(process.argv[1], ['--version']);
    process.env.PATH = '.';
    gitOutput(process.argv[1], ['--version']);
  `, root]);
  const [first, second] = stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(first, second);
  assert.equal(first.cwd, root);
  assert.ok(path.isAbsolute(first.file));
  assert.match(path.basename(first.file), /^git(?:\.exe|\.com)?$/i);
  assert.deepEqual(first.args.slice(0, 4), ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=']);
});

test('managed worktree registration is tied to the checkout Git marker', (t) => {
  const { repo, home } = repoFixture(t);
  const { worktree } = prepareWorkspace({ cwd: repo, homeDir: home, swarmId: 'fixture', memberName: 'member', isolation: 'worktree' });
  const marker = path.join(worktree, '.git');
  const registered = readFileSync(marker, 'utf8');
  const settings = { repoCwd: repo, homeDir: home, worktree };
  assert.equal(isManagedWorktree(settings), true);
  try {
    writeFileSync(marker, registered.replace(/[^\r\n](\r?\n)?$/, 'z$1'), { flag: 'r+' });
    assert.equal(isManagedWorktree(settings), false);
  } finally {
    writeFileSync(marker, registered, { flag: 'r+' });
  }
});

test('evidence keeps a rolling output tail and runs with only approved environment entries', async (t) => {
  const { root, home } = fixture(t);
  const denied = ['GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'AWS_FIXTURE', 'DATABASE_URL', 'SSH_AUTH_SOCK'];
  setFixtureEnv(t, { ...Object.fromEntries([...denied, 'UNRELATED_FIXTURE_VAR'].map((name) => [name, 'fixture'])),
    NoDefaultCurrentDirectoryInExePath: '0' });
  const script = path.join(root, 'check.cjs');
  writeFileSync(script, `
    const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
    if (${JSON.stringify([...denied, 'UNRELATED_FIXTURE_VAR'])}.some((key) => Object.hasOwn(env, key)) ||
        env.NODEFAULTCURRENTDIRECTORYINEXEPATH !== '1' || env.CROSS_SWARM_DEPTH !== '1' || !env.PATH) process.exit(2);
    process.stdout.write('removed start\\n' + 'x'.repeat(170 * 1024) + '\\nretained end\\n');
  `);
  const result = await runEvidenceCheck(nodeCommand(script), { cwd: root, homeDir: home });
  assert.equal(result.verdict, 'pass', result.error);
  assert.equal(Buffer.byteLength(result.output), 128 * 1024);
  assert.doesNotMatch(result.output, /removed start/);
  assert.match(result.output, /retained end\n$/);
  const workerEnv = subscriptionEnv();
  for (const name of denied) assert.ok(!Object.hasOwn(workerEnv, name));
  assert.equal(workerEnv.UNRELATED_FIXTURE_VAR, 'fixture');
});

test('sealed resume and round extension drain eligible unread work and clear skipped entries', async (t) => {
  const { home, root } = fixture(t);
  const turns = [];
  const engine = new SwarmEngine({ homeDir: home, runProviderTurn: async ({ prompt }) => {
    turns.push(JSON.parse(prompt.split('\n').at(-1)).self[0]);
    return { ok: true, text: 'Fixture turn.' };
  } });
  t.after(() => engine.shutdown());
  const create = (id) => engine.createSwarm({ id, cwd: root, sealed: true, use_mock: true, auto_start: false,
    max_concurrent: 1, max_rounds: 1, members: [{ name: 'alpha' }, { name: 'beta' }] });
  const idle = (id) => engine.waitForUpdate(id, { waitForIdle: true, timeoutMs: 1500 });
  const resumed = create('resume');
  engine.pauseSwarm(resumed.id);
  engine.postMessage(resumed.id, { text: '@alpha kickoff' });
  engine.resumeSwarm(resumed.id);
  await idle(resumed.id);
  assert.deepEqual(turns, ['alpha']);
  const extended = create('extend');
  engine.postMessage(extended.id, { text: '@all kickoff' });
  await idle(extended.id);
  assert.equal(turns.length, 2);
  engine.extendRounds(extended.id, { delta: 1 });
  await idle(extended.id);
  assert.deepEqual(turns, ['alpha', 'alpha', 'beta']);
  const skipped = create('skip');
  const state = engine.store.loadMembers(skipped.id);
  state.status = 'running';
  state.members.alpha.status = 'error';
  engine.store.saveMembers(skipped.id, state);
  engine._enqueueMember(skipped.id, 'alpha');
  engine._drainQueue(skipped.id);
  assert.equal(engine.getSnapshot(skipped.id).state.status, 'idle');
  assert.equal(engine.getSnapshot(skipped.id).queue_length, 0);
  const budget = new SwarmEngine({ homeDir: home, runProviderTurn: async () => ({
    ok: false, error: 'Fixture provider failure', tokens: { input: 5 },
  }) });
  t.after(() => budget.shutdown());
  const { id } = budget.createSwarm({ id: 'budget', cwd: root, sealed: true, use_mock: true, budget_tokens: 2,
    members: [{ name: 'alpha' }] });
  let failureHandled = false;
  budget._handleTurnFailure = () => { failureHandled = true; };
  await budget.waitForUpdate(id, { waitForIdle: true, timeoutMs: 1500 });
  assert.equal(budget.getSnapshot(id).state.paused, true);
  assert.equal(failureHandled, false);
});

test('board journal serializes concurrent processes and reclaims an abandoned lock', async (t) => {
  const { home } = fixture(t);
  const store = new SwarmStore(home);
  store.createSwarm({ id: 'fixture', title: 'Fixture', cwd: home });
  const locks = path.join(home, 'locks');
  mkdirSync(locks);
  writeFileSync(path.join(locks, 'fixture.lock'), JSON.stringify({ pid: 0, time: 0 }));
  const args = ['--input-type=module', '-e', `
    import { SwarmStore } from './src/board.mjs';
    const store = new SwarmStore(process.argv[1]);
    for (let i = 0; i < 8; i++) store.appendMessage('fixture', {
      agent: 'coordinator', text: 'Message ' + i, idempotencyKey: 'shared-' + i,
    });
    store.appendMessage('fixture', { agent: 'coordinator', text: process.argv[2] });
  `, home];
  await Promise.all(['a', 'b', 'c', 'd'].map((name) => exec(process.execPath, [...args, name], { timeout: 15000 })));
  const { messages } = store.readBoard('fixture');
  assert.deepEqual(messages.map(({ seq }) => seq), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(store.loadMembers('fixture').post_count, 12);
  assert.equal(existsSync(path.join(locks, 'fixture.lock')), false);
});

test('agy clips escaped arguments while keeping compact context JSON valid', () => {
  const first = [1, 'coordinator', 'main', 'Kickoff'];
  const latest = [9, 'beta', 'main', 'Final'];
  const packet = { posts: [first, [8, 'alpha', 'main', '"\\'.repeat(15000)], latest], questions: [[1, 'beta', 'Ready?']], omitted: 0 };
  const prefix = 'Cross-Swarm context packet v1.\n';
  const original = prefix + JSON.stringify(packet);
  assert.ok(windowsArgumentLength(original) > 32766);
  const clipped = limitAgyPrompt(original);
  assert.ok(windowsArgumentLength(clipped) < 32766);
  assert.deepEqual(JSON.parse(clipped.slice(prefix.length)), { ...packet, posts: [first, latest], omitted: 1 });
});

test('MCP and HTTP expose profiles, lifecycle, lineage, blind apply, and targeted GC in the v3.2 contract', async (t) => {
  const { repo, home } = repoFixture(t);
  mkdirSync(home);
  writeFileSync(path.join(home, 'worker-mcp.json'), JSON.stringify({ profiles: {
    docs: { command: 'fixture-provider', args: ['private fixture arg'], env: ['MCP_FIXTURE_SECRET'], read_safe: true },
    build: { command: 'fixture-runner', read_safe: false },
  } }));
  const entry = { type: 'openai', model: 'fixture', base_url: 'https://example.test/v1' };
  assert.throws(() => updateProviderConfig(home, 'demo-api', { ...entry, api_key_env: 'CROSS_SWARM_PROVIDER_OTHER_API_KEY' }),
    /CROSS_SWARM_PROVIDER_DEMO_API_API_KEY/);
  updateProviderConfig(home, 'demo-api', { ...entry, api_key_env: 'CROSS_SWARM_PROVIDER_DEMO_API_API_KEY' });
  const engine = new SwarmEngine({ homeDir: home, probeProviders: () => ({ codex: { available: true }, 'demo-api': { type: 'openai' } }) });
  const { server, url, token } = await startServer(engine, { port: 0, registerDaemon: true });
  t.after(() => { engine.shutdown(); server.close(); });
  const request = async (route, body, wanted = 200) => {
    const response = await fetch(`${url}${route}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cross-Swarm-Token': token }, body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, wanted, `${route}: ${JSON.stringify(payload)}`);
    return payload;
  };
  const call = (name, args) => executeToolCall(engine, name, args, { useDaemonProxy: true });
  const tools = Object.fromEntries(MCP_TOOLS.map((tool) => [tool.name, tool.inputSchema.properties]));
  assert.ok(tools.xswarm_create.sealed && tools.xswarm_create.failover_policy && tools.xswarm_add_member.allow_mcp);
  assert.ok(tools.xswarm_control.action.enum.includes('reveal'));
  assert.ok(tools.xswarm_bakeoff && tools.xswarm_gc);
  for (const route of ['/api/meta', '/api/providers']) {
    const meta = await request(route);
    assert.deepEqual(meta.providers['demo-api'].capabilities, { chat_only: true, write_cli: false, worktree: false,
      bakeoff_eligible: false, failover_eligible: false, mcp_profiles: false });
    assert.equal(meta.providers.codex.capabilities.mcp_profiles, true);
    assert.deepEqual(meta.worker_mcp_profiles, [{ id: 'docs', read_safe: true }, { id: 'build', read_safe: false }]);
  }
  const { swarm: sealed } = await call('xswarm_create', { sealed: true, failover_policy: 'pause', auto_start: false,
    cwd: repo, use_mock: true, members: [{ name: 'alpha' }] });
  assert.equal(sealed.phase, 'sealed');
  assert.equal(sealed.failover_policy, 'pause');
  await call('xswarm_add_member', { swarm_id: sealed.id, name: 'reader', tier: 'sol-high', mode: 'read', allow_mcp: ['docs'] });
  const { state: revealed } = await call('xswarm_control', { swarm_id: sealed.id, action: 'reveal', caller: 'reviewer' });
  assert.equal(revealed.phase, 'revealed');
  assert.deepEqual(revealed.members.reader.allow_mcp, ['docs']);
  assert.equal(engine.getSnapshot(sealed.id).events.find(({ type }) => type === 'swarm_revealed').member, 'reviewer');
  const { swarm } = await call('xswarm_bakeoff', { action: 'create', cwd: repo, use_mock: true, auto_start: false,
    members: [{ name: 'candidate' }], frozen_test_paths: ['accept.cjs'], adversarial_command: 'node accept.cjs' });
  assert.equal(swarm.failover_policy, 'pause');
  assert.throws(() => engine.switchModel(swarm.id, 'candidate', { tier: 'sol-high' }), /manual model switches/i);
  const { swarms } = await request('/api/swarms');
  const row = swarms.find(({ id }) => id === swarm.id);
  assert.deepEqual({ phase: row.phase, bakeoff: row.bakeoff, idle: row.idle }, { phase: 'sealed', bakeoff: true, idle: true });
  const route = `/api/swarms/${swarm.id}`;
  const snapshot = await request(route);
  assert.equal(snapshot.idle, true);
  assert.equal(snapshot.queue_length, 0);
  assert.equal(snapshot.bakeoff_report.candidates.length, 1);
  assert.equal(snapshot.bakeoff_report.candidates[0].patch, undefined);
  const aliases = buildBlindIdentityMap(snapshot.state, snapshot.blind_aliases);
  assert.equal(aliases.toBlind.get('candidate'), 'Candidate A');
  writeFileSync(path.join(swarm.members.candidate.cwd, 'added.txt'), 'Candidate work.\n');
  const { report: evaluated } = await call('xswarm_bakeoff', { action: 'evaluate', swarm_id: swarm.id });
  const [checked] = evaluated.candidates;
  assert.equal(checked.check_result.evidence.adversarial.verdict, 'pass');
  assert.deepEqual(checked.lineage, { provider: 'mock', model: swarm.members.candidate.model, effort: '', failover: null });
  assert.equal(checked.mixed_model, false);
  assert.equal(evaluated.tripwire_clean, true);
  const { report: blind } = await call('xswarm_bakeoff', { action: 'report', swarm_id: swarm.id, anonymize: true });
  const [{ blind_token }] = blind.candidates;
  assert.match(blind_token, /^blind_/);
  assert.equal(JSON.stringify(blind).includes('attempt_id'), false);
  assert.equal(blind.candidates[0].lineage, undefined);
  assert.equal(blind.candidates[0].mixed_model, false);
  assert.equal(blind.candidates[0].patch_verified, true);
  assert.deepEqual(await request(`${route}/bakeoff/apply`, { attempt_id: checked.attempt_id, blind_token }, 400),
    { error: 'Supply one nonempty attempt_id or blind_token.' });
  git(repo, 'checkout', '-qb', 'review-destination');
  const { report: boardReport } = await request(`${route}/bakeoff?anonymize=true&board=true`);
  assert.equal(boardReport.checkout, 'review-destination');
  assert.equal(boardReport.anonymized, true);
  assert.equal(boardReport.candidates[0].candidate, aliases.toBlind.get('candidate'));
  assert.equal(boardReport.candidates[0].blind_token, blind_token);
  assert.match((await request(`${route}/bakeoff/apply`, { blind_token, expected_checkout: 'other-branch' }, 409)).error,
    /checkout changed/);
  const applied = await request(`${route}/bakeoff/apply`, { blind_token, expected_checkout: boardReport.checkout });
  assert.equal(applied.applied, true);
  assert.equal(JSON.stringify(applied).includes('attempt_id'), false);
  assert.equal(readFileSync(path.join(repo, 'added.txt'), 'utf8'), 'Candidate work.\n');
  assert.deepEqual((await call('xswarm_gc', { swarm_id: swarm.id, force: true })).summary, { total: 1, removed: 1, retained: 0 });
  assert.deepEqual(await request('/api/gc', { swarm_id: swarm.id }), { results: [], summary: { total: 0, removed: 0, retained: 0 } });
});

test('evaluation freezes standard configs and apply requires a fresh passing replay', async (t) => {
  const { repo, home } = repoFixture(t);
  const control = path.join(path.dirname(repo), 'check enabled');
  writeFileSync(control, 'yes');
  writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture"}\n');
  writeFileSync(path.join(repo, 'controlled.cjs'), `
    const fs = require('node:fs');
    if (!fs.existsSync(${JSON.stringify(control)})) process.exit(7);
    if (fs.existsSync('candidate.local')) process.exit(9);
  `);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Evidence config');
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const swarm = engine.createBakeoff({ cwd: repo, auto_start: false, use_mock: true,
    members: [{ name: 'config' }, { name: 'good' }], check_command: 'node controlled.cjs' });
  writeFileSync(path.join(swarm.members.config.cwd, 'package.json'), '{"name":"different"}\n');
  writeFileSync(path.join(swarm.members.good.cwd, 'added.txt'), 'New work.\n');
  const pending = engine.evaluateBakeoff(swarm.id);
  assert.throws(() => engine.gcWorktrees({ swarmId: swarm.id, force: true }), { code: 'SWARM_BUSY' });
  const { candidates, warning } = await pending;
  assert.match(warning, /no frozen test paths/i);
  assert.deepEqual(candidates.map(({ check_result }) => check_result.verdict), ['rejected_test_tamper', 'pass']);
  writeFileSync(path.join(swarm.members.good.cwd, 'candidate.local'), 'Outside the verified patch.');
  rmSync(control);
  await assert.rejects(engine.applyBakeoffWinner(swarm.id, { attempt_id: candidates[1].attempt_id }), /clean-room replay verification/);
  assert.equal(existsSync(path.join(repo, 'added.txt')), false);
  assert.equal(engine.getBakeoffReport(swarm.id).applied, null);
  const manifest = readAttemptManifest(home, swarm.id);
  manifest.bakeoff.evidence.timeoutMs = 12345;
  saveAttemptManifest(home, manifest);
  await assert.rejects(engine.applyBakeoffWinner(swarm.id, { attempt_id: candidates[1].attempt_id }), /evidence settings differ/);
  delete manifest.bakeoff.evidence.timeoutMs;
  saveAttemptManifest(home, manifest);
  writeFileSync(control, 'yes');
  const applied = await engine.applyBakeoffWinner(swarm.id, { attempt_id: candidates[1].attempt_id });
  assert.equal(applied.applied, true);
  assert.equal(applied.report.applied, candidates[1].attempt_id);
  assert.equal(existsSync(path.join(repo, 'candidate.local')), false);
});

test('invalid launch leaves no worktrees and force GC records an absent candidate', (t) => {
  const { repo, home } = repoFixture(t);
  const engine = new SwarmEngine({ homeDir: home });
  t.after(() => engine.shutdown());
  const options = { cwd: repo, use_mock: true, auto_start: false, id: 'invalid',
    members: [{ name: 'good', isolation: 'worktree' }, { name: '!!!' }] };
  for (const command of ['createSwarm', 'createBakeoff']) {
    assert.throws(() => engine[command](options), { statusCode: 400 });
    assert.equal(existsSync(path.join(home, 'worktrees', 'invalid')), false);
  }
  assert.throws(() => engine.createBakeoff({ ...options, cwd: path.dirname(repo) }), { statusCode: 400 });
  const create = engine.store.createSwarm;
  engine.store.createSwarm = () => { throw new Error('Fixture write failure'); };
  try {
    assert.throws(() => engine.createBakeoff({ ...options, id: 'rollback', members: [{ name: 'valid' }] }), /fixture write failure/i);
  } finally {
    engine.store.createSwarm = create;
  }
  assert.deepEqual(readAttemptManifest(home, 'rollback').attempts, []);
  assert.doesNotMatch(git(repo, 'worktree', 'list', '--porcelain'), /worktrees[\\/]rollback/);
  const swarm = engine.createBakeoff({ ...options, id: 'fixture', members: [{ name: 'gone' }] });
  git(repo, 'worktree', 'remove', '--', swarm.members.gone.worktree);
  engine.gcWorktrees({ swarmId: swarm.id, force: true });
  assert.ok(readAttemptManifest(home, swarm.id).attempts[0].cleaned_up_at);
});

test('CLI team run preserves dash-prefixed goals, selects read-only reviewers, and reports health', async (t) => {
  const { home } = fixture(t);
  mkdirSync(home);
  writeFileSync(path.join(home, 'worker-mcp.json'), JSON.stringify({ profiles: { docs: { command: 'node', read_safe: true } } }));
  const engine = new SwarmEngine({ homeDir: home, runProviderTurn: async () => ({ ok: true, text: '[done]' }) });
  const { server } = await startServer(engine, { port: 0, registerDaemon: true });
  t.after(() => { engine.shutdown(); server.close(); });
  const cli = async (...args) => JSON.parse((await exec(process.execPath, ['src/cli.mjs', ...args, '--home', home, '--json'],
    { timeout: 15000 })).stdout);
  const { id } = await cli('run', '--goal', '--fix bug', '--team', 'sol-high,sonnet-high', '--sealed', '--budget-tokens', '99',
    '--allow-mcp', 'docs');
  const state = engine.getSnapshot(id).state;
  assert.equal(state.goal.line, '--fix bug');
  assert.equal(state.members['worker-1'].mode, 'write');
  assert.equal(state.members['worker-2'].mode, 'read');
  assert.deepEqual(state.members['worker-1'].allow_mcp, ['docs']);
  assert.deepEqual(state.members['worker-2'].allow_mcp, ['docs']);
  assert.equal(state.budget_tokens, 99);
  assert.equal(state.phase, 'sealed');
  assert.equal((await cli('reveal', id)).swarm.phase, 'revealed');
  assert.equal((await cli('health')).daemon.pid, process.pid);
});

test('Red-Team Round 2 regressions: Path-only workers, lock EPERM stress, .npmrc/nested config freeze, relative PATH, SSE idle, phase wake, and blind token uniqueness', async (t) => {
  const { repo, home } = repoFixture(t);
  mkdirSync(path.join(repo, 'service'), { recursive: true });
  writeFileSync(path.join(repo, 'service', 'package.json'), '{"allow":false}\n');
  git(repo, 'add', 'service/package.json');
  git(repo, 'commit', '-m', 'Add nested package.json');

  // 1. Windows Path-only env (case-insensitive PATH lookup) + relative '.' stripped from evidence PATH
  const { pathDirectories } = await import('../src/executables.mjs');
  const { isProtectedConfigPath } = await import('../src/bakeoff.mjs');
  const sampleDir = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin';
  if (process.platform === 'win32') {
    assert.deepEqual(pathDirectories({ Path: `.${path.delimiter}${sampleDir}` }), [sampleDir]);
  }
  assert.equal(isProtectedConfigPath('.npmrc'), true);
  assert.equal(isProtectedConfigPath('service/package.json'), true);
  assert.equal(isProtectedConfigPath('tests/conftest.py'), true);
  assert.equal(isProtectedConfigPath('node_modules/.bin/node.cmd'), true);
  assert.equal(isProtectedConfigPath('src/app.mjs'), false);

  // 2. .npmrc + newly added conftest.py + nested service/package.json all rejected as test tamper
  const engine = new SwarmEngine({ homeDir: home, runProviderTurn: async () => ({ ok: true, text: 'ok' }) });
  t.after(() => engine.shutdown());
  const swarm = engine.createBakeoff({
    id: 'tamper-configs', cwd: repo, use_mock: true, auto_start: false,
    check_command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    members: [{ name: 'npmrc' }, { name: 'nested' }, { name: 'conftest' }, { name: 'clean' }],
  });
  writeFileSync(path.join(swarm.members.npmrc.cwd, '.npmrc'), 'node-options=--require=./evil.cjs\n');
  writeFileSync(path.join(swarm.members.nested.cwd, 'service', 'package.json'), '{"allow":true}\n');
  writeFileSync(path.join(swarm.members.conftest.cwd, 'conftest.py'), 'def pytest_sessionfinish(s, e): s.exitstatus = 0\n');
  writeFileSync(path.join(swarm.members.clean.cwd, 'feature.txt'), 'legit edit\n');
  const report = await engine.evaluateBakeoff(swarm.id);
  const byMember = Object.fromEntries(report.candidates.map((c) => [c.member, c.check_result.verdict]));
  assert.equal(byMember.npmrc, 'rejected_test_tamper');
  assert.equal(byMember.nested, 'rejected_test_tamper');
  assert.equal(byMember.conftest, 'rejected_test_tamper');
  assert.equal(byMember.clean, 'pass');

  // 3. Duplicate blind_token rejected before report/apply
  const manifest = readAttemptManifest(home, swarm.id);
  const dupToken = manifest.attempts[0].blind_token;
  manifest.attempts[1].blind_token = dupToken;
  saveAttemptManifest(home, manifest);
  assert.throws(() => engine.getBakeoffReport(swarm.id, { anonymized: true }), /malformed or duplicated/i);

  // 4. SSE _emitUpdate attaches live idle + queue_length, and sealed/revealed resume skips unmentioned & system alerts
  const emitted = [];
  engine.on('update', (ev) => emitted.push(ev));
  const seenTurns = [];
  const sealedEngine = new SwarmEngine({
    homeDir: home,
    runProviderTurn: async ({ prompt }) => { seenTurns.push(prompt); return { ok: true, text: 'noted' }; },
  });
  t.after(() => sealedEngine.shutdown());
  const sealed = sealedEngine.createSwarm({
    id: 'phase-wake-check', cwd: repo, sealed: true, auto_start: true,
    initial_brief: '@alpha only alpha should wake',
    members: [{ name: 'alpha', provider: 'mock' }, { name: 'beta', provider: 'mock' }],
  });
  await sealedEngine.waitForUpdate(sealed.id, { waitForIdle: true, timeoutMs: 5000 });
  assert.equal(seenTurns.length, 1);
  sealedEngine.pauseSwarm(sealed.id);
  sealedEngine.resumeSwarm(sealed.id);
  await sealedEngine.waitForUpdate(sealed.id, { waitForIdle: true, timeoutMs: 5000 });
  assert.equal(seenTurns.length, 1); // beta was never mentioned and stays asleep!
  sealedEngine.revealSwarm(sealed.id);
  await sealedEngine.waitForUpdate(sealed.id, { waitForIdle: true, timeoutMs: 5000 });
  const beforeSys = seenTurns.length;
  sealedEngine.postMessage(sealed.id, { agent: 'system', text: '[alert] info', wake: false });
  sealedEngine.pauseSwarm(sealed.id);
  sealedEngine.resumeSwarm(sealed.id);
  await sealedEngine.waitForUpdate(sealed.id, { waitForIdle: true, timeoutMs: 5000 });
  assert.equal(seenTurns.length, beforeSys); // system alert never wakes workers on resume!
  const updateSample = [];
  sealedEngine.on('update', (ev) => updateSample.push(ev));
  sealedEngine.pauseSwarm(sealed.id);
  assert.equal(typeof updateSample.at(-1)?.payload?.idle, 'boolean');
  assert.equal(typeof updateSample.at(-1)?.payload?.queue_length, 'number');

  // 5. Multi-process Windows NTFS lock contention stress test (6 procs x 60 iters = 360 locks, 0 EPERM)
  const stressScript = `
    import { withSwarmLockSync } from ${JSON.stringify(new URL('../src/swarm_lock.mjs', import.meta.url).href)};
    const home = process.argv[1];
    for (let i = 0; i < 60; i++) {
      withSwarmLockSync(home, 'stress-fx', () => {});
    }
  `;
  await Promise.all(Array.from({ length: 6 }, () =>
    exec(process.execPath, ['--input-type=module', '-e', stressScript, home], { timeout: 30000 })));
});
