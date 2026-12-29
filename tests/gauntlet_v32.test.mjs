import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startServer } from '../src/server.mjs';
import { SwarmEngine } from '../src/swarm_engine.mjs';
import { executeToolCall } from '../src/mcp_server.mjs';
import { updateProviderConfig } from '../src/provider_config.mjs';
import { runProviderTurn } from '../src/runners.mjs';
import { codexMcpArgs, resolveWorkerMcp, withClaudeMcpConfig } from '../src/worker_mcp.mjs';
import { diffRepoState, gcWorktrees, prepareWorkspace, readAttemptManifest, removeWorktree, snapshotRepoState } from '../src/worktrees.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'agora-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home: path.join(root, 'home with spaces') };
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
    for (const name of ['xswarm_create', 'xswarm_add_member', 'xswarm_control', 'xswarm_post']) {
      await assert.rejects(executeToolCall(null, name, {}, { useDaemonProxy: true }), /recursion prevented/i);
    }
  } finally {
    if (previous === undefined) delete process.env.CROSS_SWARM_DEPTH;
    else process.env.CROSS_SWARM_DEPTH = previous;
  }
  assert.equal(existsSync(home), false);
});

test('sealed workers see own interleaved posts and receive hidden posts once on reveal', async (t) => {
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
  assert.deepEqual(prompts[1].posts.map(([seq]) => seq), [3]);
  assert.deepEqual(prompts[1].questions, []);
  engine.revealSwarm(id);
  await idle();
  engine.revealSwarm(id);
  assert.deepEqual(prompts.filter(({ self }) => self[0] === 'alpha').flatMap(({ posts }) => posts.map(([seq]) => seq)), [1, 3, 2, 4]);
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
  assert.equal(existsSync(path.join(swarm.members.blue.cwd, '__pycache__', 'fixture.pyc')), true);
  const bakeoff = (...args) => JSON.parse(execFileSync(process.execPath, [
    'src/cli.mjs', 'bakeoff', swarm.id, '--json', '--no-daemon', '--home', home, ...args,
  ], { encoding: 'utf8' }));
  const blind = bakeoff('--anonymize');
  assert.deepEqual(blind.candidates.map((entry) => entry.candidate), ['Candidate A', 'Candidate B']);
  const manifest = readAttemptManifest(home, swarm.id);
  assert.deepEqual(blind.candidates.map(({ attempt_id }) => attempt_id), manifest.bakeoff.blind_order);
  assert.deepEqual(engine.getBakeoffReport(swarm.id, { anonymized: true }), blind);
  const winningEntry = blind.candidates.find(({ check_result }) => check_result.verdict === 'pass');
  assert.equal(Object.hasOwn(winningEntry, 'member'), false);
  assert.match(winningEntry.patch, /candidate patch/);
  assert.match(winningEntry.patch, /candidate\.global/);
  assert.doesNotMatch(winningEntry.patch, /__pycache__/);
  const winner = winningEntry.attempt_id;
  writeFileSync(path.join(repo, 'dirty.txt'), 'dirty');
  assert.throws(() => engine.applyBakeoffWinner(swarm.id, winner), /clean/);
  rmSync(path.join(repo, 'dirty.txt'));
  assert.deepEqual(bakeoff('--apply', winner), { swarm_id: swarm.id, attempt_id: winner, applied: true });
  assert.equal(readFileSync(path.join(repo, 'added.txt'), 'utf8'), 'candidate patch\n');
  assert.equal(readFileSync(path.join(repo, 'candidate.global'), 'utf8'), 'include globally excluded fixture\n');
});

test('bake-off rejects a historical base and reports collected unevaluated work without passing evidence', (t) => {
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
  assert.equal(collected.find(({ swarm_id }) => swarm_id === swarm.id).removed, true);
  const [candidate] = engine.getBakeoffReport(swarm.id, { anonymized: true }).candidates;
  assert.equal(candidate.check_result, null);
  assert.equal(candidate.patch_verified, false);
  assert.match(candidate.patch, /pending candidate/);
  assert.throws(() => engine.applyBakeoffWinner(swarm.id, candidate.attempt_id), /passing candidate/);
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
  for (const [key, value] of Object.entries({ CROSS_SWARM_CODEX_JS: launcher, MCP_FIXTURE_SECRET: 'fixture-value' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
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
  assert.deepEqual(JSON.parse(cli('gc', '--swarm', id, '--force', '--json')), { attempts: [] });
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
