import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeGraph, computeProviderTotals, extractMentions, SwarmStore } from '../src/board.mjs';
import {
  createStreamParser, probeProviders, PROVIDER_CATALOG, registerProvider, runProviderTurn, subscriptionEnv,
} from '../src/runners.mjs';
import { isGitRepo, prepareWorkspace, removeWorktree } from '../src/worktrees.mjs';

delete process.env.CROSS_SWARM_DEPTH;

const projectRoot = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)));
const zeroTokens = { input: 0, cache_read: 0, output: 0 };

function fixture(t) {
  const root = mkdtempSync(path.join(projectRoot, '.core-test-'));
  t.after(() => {
    const resolved = realpathSync.native(root);
    assert.equal(path.dirname(resolved), projectRoot);
    assert.match(path.basename(resolved), /^\.core-test-/);
    rmSync(resolved, { recursive: true, force: true });
  });
  return root;
}

function useEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Core Test', '-c', 'user.email=core@example.test',
    '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function gitFixture(t) {
  const root = fixture(t);
  const home = path.join(root, 'swarm home');
  const repo = path.join(root, 'primary repo');
  mkdirSync(repo);
  useEnv(t, {
    CROSS_SWARM_HOME: home,
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-git-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  git(repo, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(repo, 'tracked.txt'), 'committed\n');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '--quiet', '-m', 'Initial fixture');
  return { root, home, repo };
}

function stream(provider) {
  const activities = [];
  const parser = createStreamParser(provider, (event) => activities.push(event));
  return {
    activities,
    result: parser.result,
    send(...events) {
      for (const event of events) parser.push(typeof event === 'string' ? event : JSON.stringify(event));
    },
  };
}

describe('SwarmStore', () => {
  it('creates defaults and persists member edits across store instances', (t) => {
    const root = fixture(t);
    const store = new SwarmStore(root);
    assert.deepEqual(store.listSwarms(), []);
    assert.equal(store.loadMembers('missing'), null);
    assert.deepEqual(store.readBoard('missing'), { head: 0, messages: [] });
    assert.deepEqual(store.readEvents('missing'), []);
    assert.throws(() => store.appendMessage('missing', { agent: 'sol', text: 'Hi' }), /Unknown swarm/);

    const state = store.createSwarm({ title: 'Fix checkpoints', cwd: root, members: [
      { name: 'coordinator', channels: ['main', 'review'] },
      { name: 'sol', provider: 'codex', tokens: { input: 10 } },
    ] });
    assert.match(state.id, /^sw-[a-f0-9-]{36}$/);
    assert.deepEqual(state.goal, { title: 'Fix checkpoints', line: '' });
    assert.equal(state.pattern, 'custom');
    assert.equal(state.status, 'running');
    assert.equal(state.created_at, state.updated_at);
    assert.equal(state.max_rounds, 12);
    assert.equal(state.max_concurrent, 3);
    assert.equal(state.paused, false);
    assert.equal(state.channels.main.archived, false);
    assert.deepEqual(state.threads, []);
    assert.equal(state.members.coordinator.provider, 'human');
    assert.equal(state.members.coordinator.role, 'coordinator');
    assert.equal(state.members.coordinator.mode, 'read');
    assert.deepEqual(state.members.coordinator.channels, ['main', 'review']);
    assert.deepEqual(state.members.sol.tokens, { ...zeroTokens, input: 10 });
    assert.equal(state.members.sol.status, 'waiting');
    assert.equal(state.members.sol.posts, 0);

    const reopened = new SwarmStore(root);
    assert.deepEqual(reopened.loadMembers(state.id), state);
    state.members.sol.status = 'working';
    state.members.sol.turns = 1;
    store.saveMembers(state.id, state);
    assert.deepEqual(reopened.loadMembers(state.id), state);
    assert.deepEqual(readdirSync(path.join(root, 'swarms', state.id)), ['members.json']);
    assert.throws(() => store.createSwarm({ id: state.id, title: 'Duplicate', cwd: root }), { code: 'EEXIST' });
    assert.deepEqual(reopened.loadMembers(state.id), state);
  });

  it('assigns board sequences, stores routing metadata, and filters without changing the head', (t) => {
    const root = fixture(t);
    const store = new SwarmStore(root);
    const state = store.createSwarm({ id: 'checkpoints', title: 'Checkpoints', cwd: root, members: {
      Sol: { provider: 'codex' }, Fable: { provider: 'claude' },
    } });
    state.channels.review = { topic: 'Regression checks', archived: false };
    store.saveMembers(state.id, state);
    const text = '@FABLE @All @#REVIEW Please verify #1. [CHECKPOINT]';
    const first = store.appendMessage(state.id, { agent: 'Sol', text, tags: ['checkpoint', 'handoff', 'handoff'] });
    assert.deepEqual(first, {
      seq: 1, agent: 'Sol', text, channel: 'main', time: first.time,
      mentions: ['Fable'], all: true, channel_mentions: ['review'], tags: ['checkpoint', 'handoff'],
    });
    const second = store.appendMessage(state.id, { agent: 'Fable', text: '@Sol Verified. [done]', channel: 'review' });
    const third = store.appendMessage(state.id, { agent: 'guest', text: 'Thanks' });
    assert.equal(second.seq, 2);
    assert.equal(third.seq, 3);
    assert.deepEqual(store.readBoard(state.id), { head: 3, messages: [first, second, third] });
    assert.deepEqual(store.readBoard(state.id, { since: 1, limit: 1 }), { head: 3, messages: [second] });
    assert.deepEqual(store.readBoard(state.id, { since: 1, channel: 'main' }), { head: 3, messages: [third] });
    assert.deepEqual(store.readBoard(state.id, { channel: 'review' }), { head: 3, messages: [second] });
    assert.deepEqual(store.readBoard(state.id, { limit: 0 }), { head: 3, messages: [] });
    const saved = store.loadMembers(state.id);
    assert.equal(saved.updated_at, third.time);
    assert.equal(saved.members.Sol.posts, 1);
    assert.equal(saved.members.Fable.posts, 1);
    assert.equal(Object.hasOwn(saved.members, 'guest'), false);

    const older = store.createSwarm({ id: 'earlier', title: 'Earlier', cwd: root });
    older.updated_at = '2000-01-01T00:00:00.000Z';
    store.saveMembers(older.id, older);
    mkdirSync(path.join(root, 'swarms', 'uninitialized'));
    writeFileSync(path.join(root, 'swarms', 'stray'), 'ignore');
    assert.deepEqual(store.listSwarms(), [
      { id: 'checkpoints', title: 'Checkpoints', status: 'running', pattern: 'custom', cwd: root,
        created_at: state.created_at, updated_at: third.time, phase: null, bakeoff: false, member_count: 3, post_count: 3, alert_count: 0 },
      { id: 'earlier', title: 'Earlier', status: 'running', pattern: 'custom', cwd: root,
        created_at: older.created_at, updated_at: older.updated_at, phase: null, bakeoff: false, member_count: 1, post_count: 0, alert_count: 0 },
    ]);
  });

  it('preserves intact JSONL records after an interrupted write and appends on a fresh line', (t) => {
    const root = fixture(t);
    const store = new SwarmStore(root);
    const { id } = store.createSwarm({ id: 'recovery', title: 'Recovery', cwd: root });
    const directory = path.join(root, 'swarms', id);
    const first = store.appendMessage(id, { agent: 'coordinator', text: 'First' });
    const firstEvent = store.appendEvent(id, { type: 'opened', ts: '2000-01-01T00:00:00.000Z' });
    assert.equal(firstEvent.ts, '2000-01-01T00:00:00.000Z');
    const boardFile = path.join(directory, 'board.jsonl');
    const eventsFile = path.join(directory, 'events.jsonl');
    appendFileSync(boardFile, 'null\n[]\n{"seq":2');
    appendFileSync(eventsFile, '{"type":');
    const second = store.appendMessage(id, { agent: 'coordinator', text: 'After interruption' });
    const secondEvent = store.appendEvent(id, { type: 'resumed' });
    assert.equal(second.seq, 2);
    assert.equal(new Date(secondEvent.ts).toISOString(), secondEvent.ts);
    assert.deepEqual(store.readBoard(id), { head: 2, messages: [first, second] });
    assert.deepEqual(store.readEvents(id), [firstEvent, secondEvent]);
    assert.deepEqual(store.readEvents(id, { limit: 1 }), [secondEvent]);
    assert.deepEqual(store.readEvents(id, { limit: 0 }), []);
    assert.ok(readFileSync(boardFile, 'utf8').includes(`{"seq":2\n${JSON.stringify(second)}\n`));
    assert.ok(readFileSync(eventsFile, 'utf8').includes(`{"type":\n${JSON.stringify(secondEvent)}\n`));
  });

  it('rejects traversal, absolute paths, and invalid swarm IDs at every entry point', (t) => {
    const root = fixture(t);
    const store = new SwarmStore(root);
    for (const id of ['../outside', '..\\outside', '../../outside', '.', '..', 'x/y', 'x\\y',
      '%2e%2e', '/absolute', 'C:\\absolute', 'NUL', 'COM1', 'bad\0id', '', 'a'.repeat(129), 1, null]) {
      for (const operation of [
        () => store.createSwarm({ id, title: 'Invalid', cwd: root }),
        () => store.loadMembers(id), () => store.saveMembers(id, {}), () => store.readBoard(id),
        () => store.appendMessage(id, { agent: 'coordinator', text: 'Invalid' }),
        () => store.appendEvent(id, {}), () => store.readEvents(id),
      ]) {
        assert.throws(operation, { name: 'TypeError', message: /Invalid swarmId/ }, String(id));
      }
    }
    assert.deepEqual(readdirSync(root), []);
  });

  it('rejects a swarm directory link to another data directory', (t) => {
    const root = fixture(t);
    const data = new SwarmStore(path.join(root, 'data'));
    const outside = new SwarmStore(path.join(root, 'other-data'));
    const state = outside.createSwarm({ id: 'original', title: 'Original', cwd: root });
    mkdirSync(data.swarmsDir, { recursive: true });
    symlinkSync(path.join(outside.swarmsDir, state.id), path.join(data.swarmsDir, 'alias'), 'junction');
    assert.throws(() => data.loadMembers('alias'), /Invalid swarmId/);
    assert.throws(() => data.appendEvent('alias', { type: 'invalid' }), /Invalid swarmId/);
    assert.deepEqual(outside.readEvents(state.id), []);
    assert.deepEqual(data.listSwarms(), []);
  });
});

describe('Board metadata', () => {
  it('extracts canonical mentions and recognized control tags once in source order', () => {
    const text = '(@SOL), @fable-breaker @sol @All @ALL @#rEVIEW @#MAIN @#review @#missing ' +
      '@unknown [checkpoint] [STA LL] [Stall] [blocked] [note] [PASS_CLEAN] [done]';
    assert.deepEqual(extractMentions(text, ['Sol', 'Fable-Breaker'], ['main', 'Review']), {
      mentions: ['Sol', 'Fable-Breaker'], all: true, channelMentions: ['Review', 'main'],
      tags: ['checkpoint', 'stall', 'blocked', 'pass_clean', 'done'],
    });
  });

  it('ignores email addresses, Unicode word interiors, and longer unrecognized names', () => {
    assert.deepEqual(extractMentions(
      'me@Sol.example café@Sol x_@Sol @@Sol @Sol-é @Solé @Sol_extra @Sol-unknown @allies @#Sol', ['Sol'],
    ), { mentions: [], all: false, channelMentions: [], tags: [] });
  });

  it('counts directed handoffs, channel membership, and broadcasts without duplicating recipients', () => {
    const state = { members: {
      maker: { provider: 'codex', channels: ['main', 'review'] },
      breaker: { provider: 'claude', channels: ['main', 'review'] },
      verifier: { provider: 'agy', channels: ['main'] },
      idle: { provider: 'mock' },
    } };
    const messages = [
      { agent: 'maker', mentions: ['maker', 'breaker', 'breaker', 'missing'], channel_mentions: ['review'] },
      { agent: 'maker', mentions: ['breaker'], all: true },
      { agent: 'breaker', channel_mentions: ['main'] },
      { agent: 'verifier' },
      { agent: 'missing', all: true },
    ];
    assert.deepEqual(computeGraph(state, messages), {
      nodes: Object.entries(state.members).map(([id, member]) => ({ ...member, id, name: id })),
      edges: [
        { from: 'maker', to: 'breaker', count: 2, direct: 2, viaAll: 1 },
        { from: 'maker', to: 'verifier', count: 1, direct: 0, viaAll: 1 },
        { from: 'maker', to: 'idle', count: 1, direct: 0, viaAll: 1 },
        { from: 'breaker', to: 'maker', count: 1, direct: 1, viaAll: 0 },
        { from: 'breaker', to: 'verifier', count: 1, direct: 1, viaAll: 0 },
      ],
    });
    assert.deepEqual(computeGraph({ members: {} }, messages), { nodes: [], edges: [] });
  });

  it('aggregates provider turns, cache usage, output, and wall time with missing counters', () => {
    assert.deepEqual(computeProviderTotals({ members: {
      maker: { provider: 'codex', turns: 2, tokens: { input: 120, cache_read: 80, output: 30 }, wall_ms: 400 },
      helper: { provider: 'codex', turns: 3, tokens: { input: 20, cache_read: 30, output: 12 }, wall_ms: 100 },
      reviewer: { provider: 'claude', tokens: { input: 40 } },
      coordinator: { provider: 'human' },
    } }), {
      codex: { provider: 'codex', members: 2, turns: 5, board_turns: 5, provider_steps: 5, input: 140, cache_read: 110, output: 42,
        non_cached: 40, wall_ms: 500 },
      claude: { provider: 'claude', members: 1, turns: 0, board_turns: 0, provider_steps: 0, input: 40, cache_read: 0, output: 0,
        non_cached: 40, wall_ms: 0 },
      human: { provider: 'human', members: 1, turns: 0, board_turns: 0, provider_steps: 0, ...zeroTokens, non_cached: 0, wall_ms: 0 },
    });
    assert.deepEqual(computeProviderTotals({ members: {} }), {});
  });
});

describe('Git worktrees', () => {
  it('creates and reuses a detached checkout at HEAD, then removes it through Git', (t) => {
    const { home, repo } = gitFixture(t);
    const options = { cwd: repo, swarmId: 'sw-1', memberName: 'sol', isolation: 'worktree' };
    assert.equal(isGitRepo(repo), true);
    const head = git(repo, 'rev-parse', 'HEAD');
    const branch = git(repo, 'branch', '--show-current');
    const workspace = prepareWorkspace(options);
    const expected = path.join(realpathSync.native(home), 'worktrees', 'sw-1', 'sol');
    assert.match(workspace.attempt_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(workspace, { cwd: expected, worktree: expected, branch: null, fallbackReason: null, base_sha: head, attempt_id: workspace.attempt_id });
    assert.equal(isGitRepo(workspace.cwd), true);
    assert.equal(git(workspace.cwd, 'rev-parse', 'HEAD'), head);
    assert.equal(git(workspace.cwd, 'branch', '--show-current'), '');
    assert.equal(readFileSync(path.join(workspace.cwd, 'tracked.txt'), 'utf8'), 'committed\n');
    assert.deepEqual(prepareWorkspace(options), workspace);
    assert.equal(removeWorktree({ repoCwd: repo, worktree: expected }), true);
    assert.equal(existsSync(expected), false);
    assert.equal(removeWorktree({ repoCwd: repo, worktree: expected }), false);
    assert.equal(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(repo, 'branch', '--show-current'), branch);
  });

  it('preserves dirty, unmanaged, attached, and aliased checkouts', (t) => {
    const { root, home, repo } = gitFixture(t);
    const options = { cwd: repo, swarmId: 'sw-1', memberName: 'sol', isolation: 'worktree' };
    const { worktree } = prepareWorkspace(options);
    const dirty = path.join(worktree, 'untracked.txt');
    writeFileSync(dirty, 'unsaved work');
    const remove = (target) => removeWorktree({ repoCwd: repo, worktree: target });
    assert.equal(remove(worktree), false);
    assert.equal(readFileSync(dirty, 'utf8'), 'unsaved work');
    rmSync(dirty);

    const external = path.join(root, 'other worktree');
    git(repo, 'worktree', 'add', '--quiet', '--detach', external, 'HEAD');
    const attached = path.join(path.dirname(worktree), 'attached');
    git(repo, 'worktree', 'add', '--quiet', '-b', 'other-branch', attached, 'HEAD');
    const unmanaged = path.join(path.dirname(worktree), 'unmanaged');
    mkdirSync(unmanaged);
    writeFileSync(path.join(unmanaged, 'keep.txt'), 'keep');
    assert.throws(() => prepareWorkspace({ ...options, memberName: 'unmanaged' }), /already exists/);
    const alias = path.join(path.dirname(worktree), 'alias');
    symlinkSync(worktree, alias, 'junction');
    assert.throws(() => prepareWorkspace({ ...options, memberName: 'alias' }), /Worktree directory/);
    for (const target of [attached, unmanaged, alias, external, repo, path.join(home, 'worktrees'), 'sw-1/sol']) {
      assert.equal(remove(target), false, target);
    }
    assert.equal(git(attached, 'branch', '--show-current'), 'other-branch');
    assert.equal(readFileSync(path.join(unmanaged, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(existsSync(path.join(external, 'tracked.txt')), true);
    assert.equal(remove(worktree), true);
  });

  it('falls back outside a repository, inherits on request, and rejects unsafe IDs', (t) => {
    const { root, home, repo } = gitFixture(t);
    const plain = path.join(root, 'plain');
    mkdirSync(plain);
    assert.equal(isGitRepo(plain), false);
    assert.deepEqual(prepareWorkspace({ cwd: plain, swarmId: 'safe', memberName: 'sol', isolation: 'worktree' }),
      { cwd: plain, worktree: null, branch: null, fallbackReason: 'Workspace is not a Git repository; falling back to inherit.', base_sha: null });
    assert.deepEqual(prepareWorkspace({ cwd: repo }), { cwd: repo, worktree: null, branch: null, fallbackReason: null, base_sha: git(repo, 'rev-parse', 'HEAD') });
    const options = { cwd: repo, swarmId: 'safe', memberName: 'sol', isolation: 'worktree' };
    assert.throws(() => prepareWorkspace({ ...options, swarmId: '../other' }), /Invalid swarmId/);
    assert.throws(() => prepareWorkspace({ ...options, memberName: '..\\other' }), /Invalid memberName/);
    assert.equal(existsSync(home), false);
  });
});

describe('Provider registry and environment', () => {
  it('publishes the supported subscription tiers with unique routes and display metadata', () => {
    const routes = Object.fromEntries(PROVIDER_CATALOG.map(({ provider, tier, model, effort }) =>
      [`${provider}/${tier}`, [model, effort]]));
    assert.equal(Object.keys(routes).length, PROVIDER_CATALOG.length);
    assert.deepEqual(routes, {
      'agy/neon-high': ['gemini-4-neon-high', 'high'],
      'agy/neon-xhigh': ['gemini-4-neon-xhigh', 'xhigh'],
      'agy/neon-medium': ['gemini-4-neon-medium', 'medium'],
      'agy/hydrogen': ['gemini-4-hydrogen-medium', 'medium'],
      'agy/opus-overflow': ['claude-opus-5-5-high', 'high'],
      'codex/sol-high': ['gpt-6.2-sol', 'high'],
      'codex/sol-xhigh': ['gpt-6.2-sol', 'xhigh'],
      'codex/sol-max': ['gpt-6.2-sol', 'max'],
      'codex/sol-medium': ['gpt-6.2-sol', 'medium'],
      'codex/astra-high': ['gpt-6.3-astra', 'high'],
      'codex/astra-xhigh': ['gpt-6.3-astra', 'xhigh'],
      'claude/fable-high': ['claude-fable-5-2', 'high'],
      'claude/fable-xhigh': ['claude-fable-5-2', 'xhigh'],
      'claude/opus-low': ['claude-opus-5-6', 'low'],
      'claude/opus-medium': ['claude-opus-5-6', 'medium'],
      'claude/opus-high': ['claude-opus-5-6', 'high'],
      'claude/opus-xhigh': ['claude-opus-5-6', 'xhigh'],
      'claude/opus-max': ['claude-opus-5-6', 'max'],
      'claude/sonnet-high': ['claude-sonnet-5-5', 'high'],
      'gemini/gemini-cli': ['auto', ''],
      'grok/grok-4.7': ['grok-4.7', ''],
      'opencode/opencode-default': ['default', ''],
      'mock/sim': ['mock-sim-1', ''],
    });
    for (const { label, badgeColor } of PROVIDER_CATALOG) {
      assert.ok(label.trim().length > 0);
      assert.match(badgeColor, /^#[a-f0-9]{6}$/i);
    }
    assert.deepEqual(probeProviders().mock, { available: true, bin: 'builtin:mock' });
  });

  it('registers object and function adapters and normalizes unknown providers', async (t) => {
    const cwd = fixture(t);
    useEnv(t, { CROSS_SWARM_HOME: cwd, CROSS_SWARM_CORE_SETTING: 'preserved', CROSS_SWARM_CORE_API_KEY: 'fake-credential' });
    const activity = [];
    registerProvider('core-custom', {
      probe: () => 'fixture:custom',
      run(context) {
        const { provider, model, effort, mode, prompt, sessionId, signal, onActivity, env } = context;
        assert.deepEqual([provider, model, effort, mode, context.cwd, prompt, sessionId],
          ['core-custom', 'custom-v1', 'medium', 'read', cwd, 'Inspect', 'previous']);
        assert.ok(signal instanceof AbortSignal);
        assert.equal(signal.aborted, false);
        assert.equal(env.CROSS_SWARM_CORE_SETTING, 'preserved');
        assert.equal(Object.hasOwn(env, 'CROSS_SWARM_CORE_API_KEY'), false);
        onActivity({ kind: 'status', summary: 'Custom worker active' });
        return { ok: true, rc: 0, sessionId: 'next', text: 'Inspected', turns: 1,
          tokens: { input: 8, cache_read: 4, output: 3 } };
      },
    });
    registerProvider('core-function', () => ({ ok: true, rc: 0, text: 'ok' }));
    assert.throws(() => registerProvider('', () => {}), TypeError);
    assert.throws(() => registerProvider('invalid', { run: false }), TypeError);
    const probes = probeProviders();
    assert.deepEqual(probes['core-custom'], { available: true, bin: 'fixture:custom' });
    assert.deepEqual(probes['core-function'], { available: true, bin: 'core-function' });
    const { wallMs, errorCode, errorInfo, ...result } = await runProviderTurn({ provider: 'core-custom', model: 'custom-v1',
      effort: 'medium', mode: 'read', cwd, prompt: 'Inspect', sessionId: 'previous',
      onActivity: (event) => activity.push(event) });
    assert.ok(Number.isInteger(wallMs) && wallMs >= 0);
    assert.equal(errorCode, 'none');
    assert.equal(errorInfo.code, 'none');
    assert.deepEqual(result, { ok: true, rc: 0, sessionId: 'next', text: 'Inspected', turns: 1,
      tokens: { input: 8, cache_read: 4, output: 3 }, error: '' });
    assert.deepEqual(activity, [{ kind: 'status', summary: 'Custom worker active' }]);
    assert.equal((await runProviderTurn({ provider: 'core-function', cwd, prompt: '' })).ok, true);
    const unknown = await runProviderTurn({ provider: 'core-unknown', cwd, prompt: '' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.rc, 1);
    assert.equal(unknown.error, 'Unknown provider: core-unknown');
    assert.equal(unknown.errorCode, 'cli_missing');
  });

  it('strips case-insensitive API credentials and endpoint overrides without mutating the source', () => {
    const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
      'anthropic_base_url', 'OPENAI_BASE_URL', 'CODEX_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
      'ANTIGRAVITY_API_KEY', 'apiKeys', 'custom_apikey', 'VENDOR_API_KEY_SECONDARY'];
    const keep = { Path: 'local tools', USERPROFILE: 'fixture home', CODEX_HOME: 'subscription settings',
      CLAUDE_CONFIG_DIR: 'subscription settings', MY_API_KEYBOARD: 'unrelated setting' };
    const source = Object.freeze({ ...keep, ...Object.fromEntries(keys.map((key) => [key, 'fake'])) });
    assert.deepEqual(subscriptionEnv(source), keep);
    for (const key of keys) assert.equal(source[key], 'fake');
  });
});

describe('Provider event streams', () => {
  it('parses Codex JSONL, emits live tool activity, and retains thread and usage', () => {
    const { send, activities, result } = stream('codex');
    send('CLI banner', '', 'null', { type: 'thread.started', thread_id: 'thread-1' }, { type: 'turn.started' },
      { type: 'item.started', item: { type: 'reasoning', text: ' Check   checkpoint handling. ' } },
      { type: 'item.started', item: { type: 'command_execution', id: 'cmd', command: 'node --test' } },
      { type: 'item.completed', item: { type: 'command_execution', id: 'cmd', command: 'node --test' } },
      { type: 'item.completed', item: { type: 'file_change', id: 'edit', changes: [{ path: 'src/checkpoint.mjs' }] } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'mcp', server: 'docs', tool: 'read',
        arguments: { path: 'spec.md' } } });
    assert.deepEqual(activities, [
      { kind: 'status', summary: 'Turn started' }, { kind: 'thinking', summary: 'Check checkpoint handling.' },
      { kind: 'tool', summary: 'Command: node --test' }, { kind: 'tool', summary: 'Editing src/checkpoint.mjs' },
      { kind: 'tool', summary: 'docs/read: spec.md' },
    ]);
    assert.equal(result().sessionId, 'thread-1');
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'Checkpoint fixed.' } },
      { type: 'item.completed', item: { type: 'agent_message', text: '@Fable Please verify. [done]' } },
      { type: 'turn.completed', usage: { input_tokens: 180, cached_input_tokens: 120, output_tokens: 24 } });
    assert.deepEqual(result(), { sessionId: 'thread-1', text: 'Checkpoint fixed.\n\n@Fable Please verify. [done]',
      tokens: { input: 180, cache_read: 120, output: 24 }, turns: 3, error: '' });
    assert.deepEqual(activities.at(-1), { kind: 'text', summary: '@Fable Please verify. [done]' });
  });

  it('parses Claude stream-json deltas, deduplicates tools, and respects authoritative result usage', () => {
    const { send, activities, result } = stream('claude');
    const tool = { type: 'tool_use', id: 'read-spec', name: 'Read', input: { file_path: 'spec.md' } };
    send({ type: 'system', subtype: 'init', session_id: 'claude-session' },
      { type: 'stream_event', event: { type: 'content_block_start', content_block: tool } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta',
        thinking: 'Check duplicate submissions' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking' } } });
    assert.deepEqual(activities, [
      { kind: 'status', summary: 'Session ready' }, { kind: 'tool', summary: 'Read: spec.md' },
      { kind: 'thinking', summary: 'Check duplicate submissions' }, { kind: 'text', summary: 'Checking' },
    ]);
    send({ type: 'assistant', message: { id: 'msg-1', content: [tool, { type: 'text', text: 'Checking now.' }],
      usage: { input_tokens: 9, cache_read_input_tokens: 10, output_tokens: 2 } } },
      { type: 'result', subtype: 'success', session_id: 'claude-session', num_turns: 2, result: '@Sol Verified.',
        usage: { input_tokens: 12, cache_read_input_tokens: 30, cache_creation_input_tokens: 8, output_tokens: 7 } });
    assert.equal(activities.filter(({ kind }) => kind === 'tool').length, 1);
    assert.deepEqual(result(), { sessionId: 'claude-session', text: '@Sol Verified.',
      tokens: { input: 50, cache_read: 30, output: 7 }, turns: 2, error: '' });
  });

  it('keeps delivering Claude text and updated fallback usage if the final result is missing', () => {
    const { send, result } = stream('claude');
    send({ type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: 'Read the spec.' }],
      usage: { input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } } });
    assert.deepEqual(result().tokens, { input: 10, cache_read: 3, output: 4 });
    send({ type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: 'Read the spec.' }],
      usage: { input_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 6 } } },
      { type: 'assistant', message: { id: 'msg-2', content: [{ type: 'text', text: 'Ran tests.' }],
        usage: { input_tokens: 4, cache_read_input_tokens: 1, output_tokens: 2 } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '@Sol ' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'One test failed.' } } });
    assert.equal(result().text, 'Read the spec.\n\nRan tests.\n\n@Sol One test failed.');
    assert.deepEqual(result().tokens, { input: 15, cache_read: 4, output: 8 });
  });

  it('parses agy stream-json roles, assistant fragments, tool parameters, and result stats', () => {
    const { send, activities, result } = stream('agy');
    send({ type: 'init', session_id: 'agy-session' },
      { type: 'message', role: 'user', content: 'Prompt should not become reply' },
      { type: 'thinking', text: 'Compare API options' },
      { type: 'tool_use', tool_id: 'search', tool_name: 'grep_search', parameters: { query: 'checkpoint' } },
      { type: 'tool_result', tool_id: 'search', output: 'Tool output should not become reply' },
      { type: 'message', role: 'assistant', content: '@Sol ', delta: true },
      { type: 'message', role: 'model', content: 'Tests pass.', delta: true });
    assert.deepEqual(activities, [
      { kind: 'status', summary: 'Session ready' }, { kind: 'thinking', summary: 'Compare API options' },
      { kind: 'tool', summary: 'grep_search: checkpoint' }, { kind: 'text', summary: '@Sol' },
      { kind: 'text', summary: 'Tests pass.' },
    ]);
    assert.equal(result().text, '@Sol Tests pass.');
    send({ type: 'result', status: 'success', stats: { input_tokens: 102, cached: 60, output_tokens: 5, num_turns: 3 } });
    assert.deepEqual(result(), { sessionId: 'agy-session', text: '@Sol Tests pass.',
      tokens: { input: 102, cache_read: 60, output: 5 }, turns: 3, error: '' });
  });

  it('surfaces provider error records through the result and activity callback', () => {
    const samples = [
      ['codex', { type: 'turn.failed', error: { message: 'Codex fixture failure' } }, 'Codex fixture failure'],
      ['claude', { type: 'result', subtype: 'error_during_execution', errors: ['Claude fixture failure'] },
        'Claude fixture failure'],
      ['agy', { type: 'result', status: 'failed', error: 'agy fixture failure' }, 'agy fixture failure'],
    ];
    for (const [provider, event, error] of samples) {
      const { send, activities, result } = stream(provider);
      send(event);
      assert.equal(result().error, error);
      assert.deepEqual(activities, [{ kind: 'error', summary: error }]);
    }
  });

  it('reads a real child process stream live, including split records and an unterminated final line', async (t) => {
    const cwd = fixture(t);
    const script = path.join(cwd, 'codex-fixture.mjs');
    useEnv(t, { CROSS_SWARM_CODEX_JS: script, CROSS_SWARM_CORE_API_KEY: 'fake-credential' });
    writeFileSync(script, `
      import assert from 'node:assert/strict';
      import { existsSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      const args = process.argv.slice(2);
      // Installed Codex CLI requires -C and -s on parent exec BEFORE resume <sessionId>.
      assert.equal(args[0], 'exec');
      assert.equal(args[1], '-C');
      assert.equal(args[3], '-s');
      assert.equal(args[4], 'read-only');
      assert.deepEqual(args.slice(5, 7), ['resume', 'old-thread']);
      assert.ok(args.includes('-m') && args.includes('gpt-6.2-sol'));
      assert.ok(args.includes('--json'));
      assert.ok(args.includes('model_reasoning_effort="high"'));
      assert.ok(args.includes('mcp_servers={}'));
      assert.equal(process.env.CROSS_SWARM_CORE_API_KEY, undefined);
      process.stdin.setEncoding('utf8');
      let prompt = '';
      for await (const chunk of process.stdin) prompt += chunk;
      assert.equal(prompt, 'Inspect checkpoint handling ✓');
      function emit(event, ending = '\\n') { process.stdout.write(JSON.stringify(event) + ending); }
      emit({ type: 'thread.started', thread_id: 'new-thread' }, '\\r\\n');
      process.stdout.write('{"type":"turn.');
      await delay(20);
      process.stdout.write('started"}\\n');
      while (!existsSync('received-activity')) await delay(10);
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Checked ✓' } });
      emit({ type: 'turn.completed', usage: { input_tokens: 8, cached_input_tokens: 3, output_tokens: 4 } }, '');
    `);
    const activity = [];
    const { wallMs, errorCode, errorInfo, ...result } = await runProviderTurn({ provider: 'codex', mode: 'read', cwd,
      prompt: 'Inspect checkpoint handling ✓', sessionId: 'old-thread', timeoutMs: 5000, onActivity(event) {
        activity.push(event);
        if (event.kind === 'status') writeFileSync(path.join(cwd, 'received-activity'), 'live');
      } });
    assert.ok(wallMs >= 0);
    assert.equal(errorCode, 'none');
    assert.equal(errorInfo.code, 'none');
    assert.deepEqual(result, { ok: true, rc: 0, sessionId: 'new-thread', text: 'Checked ✓',
      tokens: { input: 8, cache_read: 3, output: 4 }, turns: 1, error: '' });
    assert.deepEqual(activity, [{ kind: 'status', summary: 'Turn started' }, { kind: 'text', summary: 'Checked ✓' }]);
  });
});

describe('Simulator and cancellation', () => {
  it('streams distinct work steps and completes a resumed maker/breaker handoff', async () => {
    const roster = '\nActive Team Roster:\n- @sol-maker (maker) | mock/sim | write | waiting' +
      '\n- @neon-verifier (verifier) | mock/sim | read | waiting' +
      '\n- @fable-breaker (breaker) | mock/sim | read | waiting';
    const turn = (name, role, mode, priorReply, sessionId) => runProviderTurn({ provider: 'mock', mode, sessionId,
      prompt: `You are ${name} (role: ${role}, mode: ${mode}) in Cross-Swarm.${roster}` +
        `\nUnread Board Messages Since Your Last Read:\n${priorReply}` +
        '\n\nBoard & Peer-to-Peer Instructions:\n- Verify the regression and use [pass_clean] [done] when ready.',
      timeoutMs: 5000, onActivity: (event) => activity.push(event) });
    const activity = [];
    const maker = await turn('sol-maker', 'maker', 'write', 'Please build checkpoints.');
    assert.equal(maker.ok, true);
    assert.match(maker.sessionId, /^mock:[a-f0-9-]+:1$/);
    assert.match(maker.text, /^@fable-breaker .*checkpoint.*\[checkpoint\]$/i);
    assert.equal(maker.turns, 1);
    assert.ok(maker.tokens.input > 0 && maker.tokens.output > 0);
    assert.equal(maker.tokens.cache_read, 0);
    assert.deepEqual(activity.splice(0), [
      { kind: 'tool', summary: 'Reading T4_SPEC.md' }, { kind: 'tool', summary: 'Inspecting checkpoint handling' },
      { kind: 'tool', summary: 'Editing src/engine.mjs' }, { kind: 'tool', summary: 'Running unit tests' },
    ]);

    const breaker = await turn('fable-breaker', 'breaker', 'read', `[#1] @sol-maker (#main)\n${maker.text}`);
    assert.equal(breaker.ok, true);
    assert.match(breaker.text, /^@sol-maker .*same checkpoint twice.*\[checkpoint\]$/i);
    assert.ok(activity.some(({ kind, summary }) => kind === 'tool' && summary === 'Running regression tests'));

    const fixed = await turn('sol-maker', 'maker', 'write', `[#2] @fable-breaker (#main)\n${breaker.text}`, maker.sessionId);
    assert.equal(fixed.ok, true);
    assert.equal(fixed.sessionId, maker.sessionId.replace(/:1$/, ':2'));
    assert.match(fixed.text, /^@fable-breaker .*idempotent.*\[done\]$/i);
    assert.ok(fixed.tokens.input >= fixed.tokens.cache_read && fixed.tokens.cache_read > 0);

    const verified = await turn('fable-breaker', 'breaker', 'read', `[#3] @sol-maker (#main)\n${fixed.text}`, breaker.sessionId);
    assert.equal(verified.ok, true);
    assert.equal(verified.sessionId, breaker.sessionId.replace(/:1$/, ':2'));
    assert.match(verified.text, /^@sol-maker .*regression.*\[pass_clean\]$/i);
  });

  it('cancels an active mock turn and short-circuits an already-aborted signal', async () => {
    const abort = new AbortController();
    const events = [];
    const onActivity = (event) => { events.push(event); abort.abort(); };
    const run = () => runProviderTurn({ provider: 'mock', prompt: 'Implement checkpoints',
      signal: abort.signal, onActivity, timeoutMs: 5000 });
    for (const result of [await run(), await run()]) {
      const { errorCode, errorInfo, ...core } = result;
      assert.equal(errorCode, 'cancelled');
      assert.equal(errorInfo.code, 'cancelled');
      assert.deepEqual({ ...core, wallMs: 0 }, { ok: false, rc: 130, error: 'Provider turn cancelled',
        sessionId: null, text: '', tokens: zeroTokens, turns: 0, wallMs: 0 });
    }
    assert.deepEqual(events, [{ kind: 'tool', summary: 'Reading T4_SPEC.md' }]);
  });

  it('reports a provider deadline separately from caller cancellation', async () => {
    const result = await runProviderTurn({ provider: 'mock', prompt: 'Inspect', timeoutMs: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.rc, 124);
    assert.equal(result.error, 'Provider turn timed out after 10ms');
    assert.equal(result.text, '');
  });

  it('stops a running CLI child when its caller aborts during streamed activity', async (t) => {
    const cwd = fixture(t);
    const script = path.join(cwd, 'codex-cancel.mjs');
    useEnv(t, { CROSS_SWARM_CODEX_JS: script });
    writeFileSync(script, `
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'active-thread' }));
      console.log(JSON.stringify({ type: 'turn.started' }));
      setTimeout(() => console.log(JSON.stringify({ type: 'item.completed',
        item: { type: 'agent_message', text: 'Late reply' } })), 5000);
    `);
    const abort = new AbortController();
    const events = [];
    const result = await runProviderTurn({ provider: 'codex', cwd, prompt: 'Wait', signal: abort.signal,
      timeoutMs: 7000, onActivity(event) { events.push(event); abort.abort(); } });
    assert.equal(result.ok, false);
    assert.equal(result.rc, 130);
    assert.equal(result.error, 'Provider turn cancelled');
    assert.equal(result.sessionId, 'active-thread');
    assert.equal(result.text, '');
    assert.deepEqual(events, [{ kind: 'status', summary: 'Turn started' }]);
  });
});
