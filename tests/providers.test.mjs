import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildGrokArgs,
  buildOpenCodeArgs,
  createStreamParser,
  getFailoverRoute,
  opencodeDeclaredEnv,
  runProviderTurn,
} from '../src/runners.mjs';
import { readProviderConfig, updateProviderConfig } from '../src/provider_config.mjs';
import { createServer } from '../src/server.mjs';
import { SwarmEngine } from '../src/swarm_engine.mjs';

delete process.env.CROSS_SWARM_DEPTH;

async function runServer(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function tempHome(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cross-swarm-provider-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('provider settings, connection check, and compact swarm use the selected API end to end', async (t) => {
  const homeDir = await tempHome(t);
  const engine = new SwarmEngine({ homeDir });
  t.after(() => engine.shutdown());
  const requests = [];
  const backend = await runServer(t, createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'fixture-model' }] } : {
      choices: [{ message: { content: requests.length > 2 ? 'Follow-up response' : 'Reviewed the fixture.' } }],
      usage: { prompt_tokens: 15, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
    }));
  }));
  const base = await runServer(t, createServer(engine, { authToken: 'fixture-daemon-token' }));
  const envName = 'CROSS_SWARM_PROVIDER_FIXTURE_API_KEY';
  const previous = process.env[envName];
  process.env[envName] = 'fixture-key-value';
  t.after(() => {
    if (previous === undefined) delete process.env[envName];
    else process.env[envName] = previous;
  });
  const config = {
    id: 'fixture', type: 'openai', label: 'Fixture', model: 'fixture-model',
    base_url: `${backend}/v1`, api_key_env: envName,
  };
  const url = `${base}/api/custom-providers`;
  const mutation = (origin, body = config) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await mutation()).status, 403);
  assert.equal((await mutation(base.replace('127.0.0.1', 'localhost'))).status, 403);
  assert.equal((await mutation(base, { ...config, base_url: 'http://example.invalid/v1' })).status, 400);
  for (const host of ['169.254.169.254', '[febf::1]', '[::ffff:169.254.169.254]', 'metadata.google.internal', '[fd00:ec2::254]', '[fd20:ce::254]']) {
    assert.equal((await mutation(base, { ...config, base_url: `https://${host}/v1` })).status, 400);
  }
  assert.equal((await mutation(base, { ...config, api_key: 'should-never-be-stored' })).status, 400);
  assert.equal((await mutation(base, { ...config, api_key_env: 'AWS_SECRET_ACCESS_KEY' })).status, 400);
  const saved = await mutation(base);
  assert.equal(saved.status, 200);
  const settings = await saved.json();
  assert.deepEqual(settings.configured, [config]);
  assert.equal(settings.catalog.find((route) => route.provider === 'fixture').tier, 'configured:fixture');
  assert.equal(settings.providers.fixture.available, true);
  assert.equal((await readFile(path.join(homeDir, 'providers.json'), 'utf8')).includes('fixture-key-value'), false);

  const checked = await fetch(`${url}/fixture/test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' }, body: '{}',
  });
  assert.equal((await checked.json()).ok, true);
  assert.deepEqual(requests[0], { method: 'GET', url: '/v1/models', auth: 'Bearer fixture-key-value', body: null });

  const create = await fetch(`${base}/api/swarms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cross-Swarm-Token': 'fixture-daemon-token' },
    body: JSON.stringify({
      goal: 'Review the fixture', initial_brief: '@reviewer Your first checkpoint.', compact_packets: true,
      pattern: 'custom', cwd: homeDir,
      members: [{ name: 'reviewer', tier: 'configured:fixture', role: 'reviewer', mode: 'write' }],
    }),
  });
  assert.equal(create.status, 201);
  const { swarm } = await create.json();
  await engine.waitForUpdate(swarm.id, { waitForIdle: true, timeoutMs: 5000 });
  assert.equal(requests[1].url, '/v1/chat/completions');
  assert.equal(requests[1].body.model, 'fixture-model');
  assert.equal(requests[1].body.stream, false);
  const firstPrompt = requests[1].body.messages[0].content;
  const packet = JSON.parse(firstPrompt.slice(firstPrompt.lastIndexOf('\n') + 1));
  assert.deepEqual(packet.self, ['reviewer', 'reviewer', 'read']);
  assert.deepEqual(packet.posts[0], [1, 'coordinator', 'main', '@reviewer Your first checkpoint.']);
  assert.equal(packet.workspace, undefined);
  assert.equal(engine.store.loadMembers(swarm.id).compact_packets, true);
  assert.deepEqual(engine.store.loadMembers(swarm.id).members.reviewer.tokens, { input: 15, cache_read: 3, output: 5 });

  engine.postMessage(swarm.id, { text: '@reviewer Follow up.', agent: 'coordinator' });
  await engine.waitForUpdate(swarm.id, { waitForIdle: true, timeoutMs: 5000 });
  assert.match(requests[2].body.messages[0].content, /Reviewed the fixture\./);
  assert.match(requests[2].body.messages[0].content, /Follow up\./);

  assert.equal((await fetch(`${url}/fixture`, { method: 'DELETE' })).status, 403);
  const removed = await fetch(`${url}/fixture`, { method: 'DELETE', headers: { 'x-cross-swarm-token': 'fixture-daemon-token' } });
  assert.deepEqual((await removed.json()).configured, []);
  assert.equal(getFailoverRoute({ provider: 'fixture' }, { availableProviders: { codex: { available: true } } }), null);
  await writeFile(path.join(homeDir, 'providers.json'), '{not json');
  const invalid = await (await fetch(`${base}/api/providers`)).json();
  assert.deepEqual(invalid.configured, []);
  assert.match(invalid.config_error, /readable JSON file/);
  assert.ok(invalid.catalog.some((route) => route.provider === 'mock'));
});

test('custom CLI passes literal stdin, honors mode, and fails closed on invalid provider settings', async (t) => {
  const homeDir = await tempHome(t);
  const script = path.join(homeDir, 'echo model.mjs');
  await writeFile(script, `const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);\nprocess.stdout.write(process.argv[2] + '|' + Buffer.concat(chunks).toString());\n`);
  const config = { type: 'cli', command: process.execPath, args: [script, '{model}'], model: 'demo', mode: 'write' };
  updateProviderConfig(homeDir, 'echo', config);
  const prompt = 'No shell variables here: $(literal) & B | <C> 😃';
  const result = await runProviderTurn({ homeDir, provider: 'echo', mode: 'write', cwd: homeDir, prompt });
  assert.equal(result.ok, true);
  assert.equal(result.text, `demo|${prompt}`);
  const read = await runProviderTurn({ homeDir, provider: 'echo', mode: 'read', cwd: homeDir, prompt });
  assert.match(read.error, /requires a write member/);
  await writeFile(path.join(homeDir, 'providers.json'), '{"providers":[{"type":"openai"}]}');
  assert.throws(() => readProviderConfig(homeDir), /provider ID/);
  assert.throws(() => updateProviderConfig(homeDir, 'echo', config), /provider ID/);
});

test('native Grok and Gemini stream parsers preserve final text, session, activity and usage', () => {
  const activities = [];
  const grok = createStreamParser('grok', (entry) => activities.push(entry));
  for (const line of [
    { type: 'text', data: 'Checking ' }, { type: 'text', data: 'the file.' },
    { type: 'tool_call', toolCallId: 'call_1', toolName: 'read_file' },
    { type: 'text', data: 'First ' }, { type: 'text', data: 'answer.' },
    { type: 'end', sessionId: 'grok-session', num_turns: 3, usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 3 } },
  ]) grok.push(JSON.stringify(line));
  assert.deepEqual(grok.result(), { text: 'Checking the file.\n\nFirst answer.', turns: 3, sessionId: 'grok-session', tokens: { input: 14, cache_read: 4, output: 3 }, error: '' });
  assert.deepEqual(activities, [
    { kind: 'text', summary: 'Checking the file.' },
    { kind: 'tool', summary: 'read_file' },
    { kind: 'text', summary: 'First answer.' },
  ]);

  const geminiActivities = [];
  const gemini = createStreamParser('gemini', (entry) => geminiActivities.push(entry));
  for (const line of [
    { type: 'init', session_id: 'gemini-session' },
    { type: 'message', role: 'user', content: 'Do not echo.' },
    { type: 'message', role: 'assistant', content: 'Reading ', delta: true },
    { type: 'message', role: 'assistant', content: 'Reading it.' },
    { type: 'tool_use', tool_name: 'read_file', parameters: { file_path: 'example.md' } },
    { type: 'message', role: 'assistant', content: 'Ready.', delta: true },
    { type: 'result', status: 'success', stats: { input_tokens: 10, cached: 2, output_tokens: 5 } },
  ]) gemini.push(JSON.stringify(line));
  assert.deepEqual(gemini.result(), { text: 'Reading it.\n\nReady.', turns: 1, sessionId: 'gemini-session', tokens: { input: 10, cache_read: 2, output: 5 }, error: '' });
  assert.deepEqual(geminiActivities.find((entry) => entry.kind === 'tool'), { kind: 'tool', summary: 'read_file: example.md' });

  const partialGrok = createStreamParser('grok');
  const usage = { type: 'usage', messageId: 'message-1', usage: { input_tokens: 2, cache_read_input_tokens: 4, output_tokens: 3 } };
  partialGrok.push(JSON.stringify(usage));
  partialGrok.push(JSON.stringify(usage));
  assert.deepEqual(partialGrok.result().tokens, { input: 6, cache_read: 4, output: 3 });
});

test('Grok passes a single prompt file and uses an explicit read-only tool list', () => {
  const promptFile = path.join('folder with spaces', 'prompt.txt');
  const readArgs = buildGrokArgs({ mode: 'read', model: 'grok-4.7', promptFile, sessionId: 'session-fixture' });
  assert.deepEqual(readArgs.slice(-2), ['--prompt-file', promptFile]);
  assert.equal(readArgs.some((arg) => arg === '-p' || arg.startsWith('--single')), false);
  assert.equal(readArgs[readArgs.indexOf('--tools') + 1], 'read_file,list_dir,grep,glob');
  assert.equal(readArgs[readArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(readArgs.includes('MCPTool(*)'));
  assert.ok(readArgs.includes('--resume=session-fixture'));

  const writeArgs = buildGrokArgs({ mode: 'write', model: 'grok-4.7', promptFile });
  assert.deepEqual(writeArgs.slice(-2), ['--prompt-file', promptFile]);
  assert.equal(writeArgs[writeArgs.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(writeArgs.includes('Write'));
  assert.equal(writeArgs.includes('--always-approve'), false);
});

test('Gemini launch sets read policy and passes a literal board packet over stdin', async (t) => {
  const homeDir = await tempHome(t);
  const launcher = path.join(homeDir, 'fixture gemini.mjs');
  await writeFile(launcher, `const chunks = [];\nfor await (const chunk of process.stdin) chunks.push(chunk);\nconsole.log(JSON.stringify({ type: 'message', role: 'assistant', content: JSON.stringify({ args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString() }) }));\n`);
  const previous = process.env.CROSS_SWARM_GEMINI_BIN;
  process.env.CROSS_SWARM_GEMINI_BIN = launcher;
  t.after(() => {
    if (previous === undefined) delete process.env.CROSS_SWARM_GEMINI_BIN;
    else process.env.CROSS_SWARM_GEMINI_BIN = previous;
  });
  const packet = JSON.stringify({ text: '@reviewer read this' });
  const prompt = `Cross-Swarm context packet v1. Tag @peer.\n${packet}`;
  const read = await runProviderTurn({ homeDir, provider: 'gemini', mode: 'read', prompt, sessionId: 'fixture-session' });
  assert.equal(read.ok, true);
  const launched = JSON.parse(read.text);
  assert.deepEqual(launched.args.slice(0, 6), ['-p', '', '--output-format', 'stream-json', '--approval-mode', 'plan']);
  assert.equal(launched.args[6], '--policy');
  assert.match(launched.args[7], /gemini-read\.toml$/);
  assert.equal(launched.args[8], '--resume=fixture-session');
  assert.equal(launched.prompt.split('\n')[1].includes('@'), false);
  assert.deepEqual(JSON.parse(launched.prompt.split('\n')[1]), JSON.parse(packet));

  const write = await runProviderTurn({ homeDir, provider: 'gemini', mode: 'write', prompt, model: 'gemini-fixture' });
  assert.equal(write.ok, true);
  const writeArgs = JSON.parse(write.text).args;
  assert.equal(writeArgs[5], 'auto_edit');
  assert.equal(writeArgs.includes('--policy'), false);
  assert.equal(writeArgs.includes('--model=gemini-fixture'), true);
});

test('OpenAI-compatible adapters refuse redirects before transmitting credentials to another origin', async (t) => {
  const homeDir = await tempHome(t);
  let redirected = false;
  const destination = await runServer(t, createHttpServer((_req, res) => {
    redirected = true;
    res.end();
  }));
  const endpoint = await runServer(t, createHttpServer((_req, res) => {
    res.writeHead(307, { Location: `${destination}/capture` }).end();
  }));
  updateProviderConfig(homeDir, 'redirect', { type: 'openai', base_url: `${endpoint}/v1`, model: 'demo' });
  const result = await runProviderTurn({ homeDir, provider: 'redirect', prompt: 'local test' });
  assert.match(result.error, /redirect/);
  assert.equal(redirected, false);
});

test('compact mock workers can hand off, resume and reach a verified outcome', async (t) => {
  const homeDir = await tempHome(t);
  const engine = new SwarmEngine({ homeDir });
  t.after(() => engine.shutdown());
  const swarm = engine.createSwarm({
    goal: 'Verify the checkpoint workflow.', pattern: 'custom', use_mock: true, compact_packet: true,
    cwd: homeDir, initial_brief: '@maker Implement the checkpoint, then ask @breaker to verify.',
    members: [{ name: 'maker', role: 'maker', mode: 'write' }, { name: 'breaker', role: 'breaker', mode: 'read' }],
  });
  const settled = await engine.waitForUpdate(swarm.id, { waitForIdle: true, timeoutMs: 10_000 });
  assert.equal(settled.timedOut, false);
  assert.equal(settled.state.compact_packets, true);
  assert.equal(settled.state.status, 'completed');
  assert.ok(settled.state.members.maker.turns > 1);
  assert.ok(settled.state.members.breaker.turns > 1);
  assert.ok(settled.messages.some((message) => message.tags.includes('pass_clean')));
});

test('native OpenCode args, stream parser, and scoped provider env work cleanly', async (t) => {
  const readArgs = buildOpenCodeArgs({ mode: 'read', model: 'default', sessionId: 'ses_123' });
  assert.deepEqual(readArgs, ['run', '--archived', '--format', 'json', '--agent', 'plan', '-s', 'ses_123']);

  const writeArgs = buildOpenCodeArgs({ mode: 'write', model: 'xfield/kimi-k3.1-pro-uncensored' });
  assert.deepEqual(writeArgs, [
    'run', '--archived', '--format', 'json', '--agent', 'build', '--auto', '-m', 'xfield/kimi-k3.1-pro-uncensored',
  ]);

  const activities = [];
  const parser = createStreamParser('opencode', (entry) => activities.push(entry));
  for (const line of [
    { type: 'step_start', sessionID: 'ses_abc', part: { type: 'step-start' } },
    { type: 'tool', sessionID: 'ses_abc', part: { callID: 'call_1', tool: 'read', state: { input: { file_path: 'src/app.mjs' } } } },
    { type: 'text', sessionID: 'ses_abc', part: { type: 'text', text: 'Verified the fix.' } },
    { type: 'step_finish', sessionID: 'ses_abc', part: { id: 'prt_1', reason: 'stop', tokens: { input: 100, output: 25, reasoning: 10, cache: { read: 40, write: 0 } } } },
  ]) parser.push(JSON.stringify(line));
  assert.deepEqual(parser.result(), {
    text: 'Verified the fix.',
    turns: 1,
    sessionId: 'ses_abc',
    tokens: { input: 140, cache_read: 40, output: 25 },
    error: '',
  });
  assert.ok(activities.some((a) => a.kind === 'tool' && a.summary === 'read: src/app.mjs'));

  const dir = await tempHome(t);
  const cfgPath = path.join(dir, 'opencode.json');
  await writeFile(cfgPath, JSON.stringify({
    model: 'xfield/kimi-k3.1-pro-uncensored',
    providers: {
      xfield: { env: ['XFIELD_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN'] },
    },
  }));
  const env = opencodeDeclaredEnv({
    PATH: '/usr/bin',
    XFIELD_API_KEY: 'declared-secret',
    UNDECLARED_API_KEY: 'must-strip',
    AWS_SECRET_ACCESS_KEY: 'must-block',
    GITHUB_TOKEN: 'must-block',
  }, cfgPath);
  assert.equal(env.XFIELD_API_KEY, 'declared-secret');
  assert.equal(env.UNDECLARED_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test('compact_packets defaults to true and can be opted out with compact_packets: false', async (t) => {
  const homeDir = await tempHome(t);
  const seen = [];
  const engine = new SwarmEngine({
    homeDir,
    runProviderTurn: async ({ prompt }) => {
      seen.push(prompt);
      return { ok: true, rc: 0, sessionId: 's1', text: 'Done. [done]', tokens: { input: 10, cache_read: 0, output: 5 }, turns: 1, wallMs: 5, error: '' };
    },
  });
  t.after(() => engine.shutdown());

  const defaultSwarm = engine.createSwarm({
    title: 'Default Compact',
    cwd: homeDir,
    members: [{ name: 'worker', provider: 'mock', model: 'mock-sim-1', role: 'builder' }],
    initial_brief: '@worker Say hi.',
  });
  await engine.waitForUpdate(defaultSwarm.id, { waitForIdle: true, timeoutMs: 3000 });
  assert.equal(engine.store.loadMembers(defaultSwarm.id).compact_packets, true);
  assert.ok(seen[0].startsWith('Cross-Swarm context packet v1.'));

  const verboseSwarm = engine.createSwarm({
    title: 'Verbose Opt-Out',
    cwd: homeDir,
    compact_packets: false,
    members: [{ name: 'worker', provider: 'mock', model: 'mock-sim-1', role: 'builder' }],
    initial_brief: '@worker Say hi.',
  });
  await engine.waitForUpdate(verboseSwarm.id, { waitForIdle: true, timeoutMs: 3000 });
  assert.equal(engine.store.loadMembers(verboseSwarm.id).compact_packets, false);
  assert.equal(seen[1].startsWith('Cross-Swarm context packet v1.'), false);
  assert.match(seen[1], /Board & Peer-to-Peer Instructions:/);
});
