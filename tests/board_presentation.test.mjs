import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { bakeoffBlindAliases, bakeoffReport } from '../src/bakeoff.mjs';
import * as presentation from '../ui/board-presentation.js';
import { computeLayout, placeEdgeCountLabels } from '../ui/graph.js';

const { buildBlindIdentityMap, formatMessageBody, formatMessagePreview, getCandidatePresentation } = presentation;

test('Board aliases obey the manifest order across previews, mentions, and Apply tokens', () => {
  const names = ['alpha', 'bravo', 'charlie'];
  const state = {
    id: 'blind-parity', bakeoff: true,
    members: Object.fromEntries(names.map((name) => [name, { name, provider: 'codex', model: 'fixture-model' }])),
  };
  const manifest = {
    swarm_id: state.id,
    bakeoff: { blind_order: ['charlie-id', 'alpha-id', 'bravo-id'], base_sha: 'fixture-base' },
    attempts: names.map((member) => ({ member, attempt_id: member + '-id', blind_token: 'blind_' + member })),
  };
  const aliases = bakeoffBlindAliases(manifest);
  const board = buildBlindIdentityMap(state, aliases);
  const fallback = buildBlindIdentityMap({ ...state, bakeoff: false });
  const report = bakeoffReport('', manifest, { anonymized: true, summary: true });
  assert.equal(fallback.toReal.get('Candidate A'), 'bravo');
  assert.equal(board.toReal.get('Candidate A'), 'charlie');
  assert.equal(board.mask('@charlie used Codex fixture-model'), '@Candidate A used [hidden] [hidden]');
  assert.equal(board.unmaskMentions('@Candidate A #8 @Candidate C'), '@charlie #8 @bravo');
  assert.equal(report.anonymized, true);
  for (const [index, alias] of aliases.entries()) {
    const candidate = report.candidates[index];
    assert.equal(board.toBlind.get(alias.member), candidate.candidate);
    assert.equal(alias.blind_token, candidate.blind_token);
    assert.equal(Object.hasOwn(candidate, 'member'), false);
  }
  assert.equal(buildBlindIdentityMap(state).toBlind.get('charlie'), 'Candidate');
});

test('Board Markdown keeps emphasis pairs separate and shields code before citations', () => {
  const options = { validSeqs: new Set([1]), mentions: new Set(['candidate a']) };
  assert.equal(formatMessageBody('**A** vs **B**', options), '<p><strong>A</strong> vs <strong>B</strong></p>');
  assert.equal(formatMessageBody('**Read ' + '\u0060x**2 #1\u0060' + ' next**', options),
    '<p><strong>Read <code class="inline-code">x**2 #1</code> next</strong></p>');
  const board = formatMessageBody('@Candidate A cites #1; ' + '\u0060@Candidate A #1\u0060' + ' and #2', options);
  assert.equal((board.match(/data-jump-seq/g) || []).length, 1);
  assert.equal((board.match(/class="mention-pill"/g) || []).length, 1);
  assert.match(board, /<code class="inline-code">@Candidate A #1<\/code>/);
});

test('Blind Markdown masks identities after escapes, emphasis, and invisible characters are resolved', () => {
  const map = buildBlindIdentityMap({
    id: 'sealed', members: {
      alpha: { name: 'alpha', provider: 'claude', model: 'claude-opus-5-5' },
      bravo: { name: 'bravo', provider: 'codex', model: 'gpt-6.2-sol' },
    },
  });
  const text = 'gpt\\-6.2\\-sol **al**pha cl\u200ba\u200eude';
  const expected = `[hidden] ${map.toBlind.get('alpha')} [hidden]`;
  assert.equal(formatMessageBody(text, { mask: map.mask }), `<p>${expected}</p>`);
  assert.equal(formatMessagePreview(text, map.mask), expected);
  assert.equal(formatMessageBody('**claude**', { mask: map.mask }), '<p><strong>[hidden]</strong></p>');
  assert.equal(formatMessageBody('**Read** &amp;', { mask: map.mask }), '<p><strong>Read</strong> &amp;amp;</p>');
});

test('Blind masking covers default-ignorable characters and compatibility spellings', () => {
  const { mask } = buildBlindIdentityMap({
    id: 'sealed', members: { alpha: { name: 'alpha', provider: 'claude' } },
  });
  const invisible = '\u0000\u00ad\u034f\u180e\u200d\u202a\u202e\u2060\u2064\u2066\u2069\ufe0f\u{e0100}';
  for (const char of invisible) {
    const text = `cl${char}aude`;
    assert.equal(mask(text), '[hidden]', `U+${char.codePointAt(0).toString(16)}`);
  }
  const text = 'cl\u200d\u2060aude ａｌｐｈａ';
  assert.equal(formatMessageBody(text, { mask }), '<p>[hidden] Candidate A</p>');
  assert.equal(formatMessagePreview(text, mask), '[hidden] Candidate A');
  assert.equal(formatMessageBody('ａｌｐｈａ ＜example＞', { mask }), '<p>Candidate A &lt;example&gt;</p>');
  assert.equal(mask('@alpha uses x²'), '@Candidate A uses x²');
});

test('Blind masking recognizes underscore wrappers and preserves longer identifiers', () => {
  const { mask } = buildBlindIdentityMap({
    id: 'sealed', members: { alpha: { name: 'alpha', provider: 'codex', model: 'gpt_6' } },
  });
  const text = String.raw`_alpha_ \_alpha_ __alpha__ gpt_6 _gpt_6_ my_alpha my\_alpha alpha_worker`;
  const expected = '_Candidate A_ _Candidate A_ __Candidate A__ [hidden] _[hidden]_ my_alpha my_alpha alpha_worker';
  assert.equal(formatMessageBody(text, { mask }), `<p>${expected}</p>`);
  assert.equal(formatMessagePreview(text, mask), expected);
  assert.equal(mask('_alpha_ my_alpha alpha_worker gpt_6'), '_Candidate A_ my_alpha alpha_worker [hidden]');
});

test('Board Markdown renders a 192 KB line of unmatched emphasis as escaped text in under 50 ms', () => {
  const text = '**a '.repeat(48_000) + '<example>';
  const start = performance.now();
  const rendered = formatMessageBody(text);
  const elapsed = performance.now() - start;
  assert.equal(rendered, '<p>' + '**a '.repeat(48_000) + '&lt;example&gt;</p>');
  assert.ok(elapsed < 50, `Large Markdown line took ${elapsed.toFixed(1)} ms`);
});

test('Board tables keep pipes inside code, escaped separators, and cells beyond the header', () => {
  const text = '| Note |\n| --- |\n| `x|y` | a\\|b | ``x`|y`` |';
  assert.match(formatMessageBody(text),
    /<td><code class="inline-code">x\|y<\/code><\/td><td>a\|b<\/td><td><code class="inline-code">x`\|y<\/code><\/td>/);
});

function boardController(fetch, graph) {
  const source = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('(() => {');
  const end = source.lastIndexOf('})();');
  const context = {
    ...presentation, createBlindMap: buildBlindIdentityMap, fetch,
    window: { matchMedia: () => ({ matches: false }), CrossSwarmGraph: graph },
    document: {
      getElementById: () => ({ querySelectorAll: () => [], setAttribute() {}, removeAttribute() {}, scrollTo() {} }),
      querySelectorAll: () => [], readyState: 'loading', addEventListener() {},
    },
  };
  return runInNewContext(source.slice(start, end) + `
    return { app, dom, rememberDraft, draftForDisplay, runControlAction, draftKey,
      renderBoard, renderOverview, updateGraphView };
  })();`, context);
}

test('Blind Board posts, Latest update, and Graph handoffs conceal the same identities', () => {
  let graphSnapshot;
  const { app, dom, renderBoard, renderOverview, updateGraphView } = boardController(undefined, {
    update(snapshot) { graphSnapshot = snapshot; },
  });
  const text = '_alpha_ \\_alpha_ cl\u200d\u2060aude ａｌｐｈａ my_alpha';
  const state = {
    id: 'sealed', phase: 'sealed', members: { alpha: { name: 'alpha', provider: 'claude' } },
  };
  app.activeSwarmId = state.id;
  app.blindModeBySwarm.set(state.id, true);
  app.graphMounted = true;
  app.snapshot = { state, messages: [{ seq: 1, agent: 'alpha', channel: 'main', mentions: ['alpha'], text }] };

  renderBoard();
  renderOverview();
  updateGraphView();

  const expected = '_Candidate A_ _Candidate A_ [hidden] Candidate A my_alpha';
  assert.ok(dom.boardFeed.innerHTML.includes(`<p>${expected}</p>`), 'Board post');
  assert.ok(dom.overviewLatest.innerHTML.includes(` · ${expected}</p>`), 'Latest update');
  assert.equal(graphSnapshot?.blind, true);
  assert.equal(graphSnapshot.messages[0].text, expected);
  assert.equal(graphSnapshot.messages[0].agent, 'Candidate A');
  assert.equal(graphSnapshot.messages[0].mentions[0], 'Candidate A');
});

test('Live member and channel additions preserve the canonical recipients of a Blind draft', () => {
  const { app, dom, draftForDisplay, rememberDraft, draftKey } = boardController();
  const worker = (name) => ({ name, provider: 'mock' });
  const state = {
    id: 'standard', phase: 'sealed', channels: { main: {}, notes: {} },
    members: { alpha: worker('alpha'), bravo: worker('bravo'), charlie: worker('charlie') },
  };
  app.activeSwarmId = state.id;
  app.snapshot = { state, messages: [] };
  app.blindModeBySwarm.set(state.id, true);
  const canonical = '@alpha please check @#notes';
  const draft = draftForDisplay(canonical);
  assert.equal(draft, '@Candidate C please check @#channel-1');
  dom.boardComposerInput.value = draft;
  rememberDraft();
  assert.equal(app.drafts.get(draftKey()), canonical);

  app.snapshot.state = {
    ...state, members: { ...state.members, golf: worker('golf') },
    channels: { ...state.channels, abc: {} },
  };
  assert.equal(draftForDisplay(canonical), draft);
  assert.equal(draftForDisplay('@golf check @#abc'), '@Candidate D check @#channel-2');
  dom.boardComposerInput.value = draft + ' before the review';
  rememberDraft();
  assert.equal(app.drafts.get(draftKey()), canonical + ' before the review');
});

test('A delayed control response cannot replace a different or reselected swarm', async () => {
  let resolve;
  const { app, runControlAction } = boardController((path) => {
    assert.equal(path, './api/swarms/standard/control');
    return new Promise((done) => { resolve = done; });
  });
  for (const id of ['blind-bakeoff', 'standard']) {
    app.activeSwarmId = 'standard';
    app.selection = { swarmId: 'standard' };
    app.snapshot = { state: { id: 'standard', status: 'idle' } };
    const pending = runControlAction('pause');
    const selected = { id, status: 'idle', bakeoff: id === 'blind-bakeoff' };
    app.activeSwarmId = id;
    app.selection = { swarmId: id };
    app.snapshot = { state: selected };
    resolve(new Response(JSON.stringify({ state: { id: 'standard', status: 'paused' } }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    await pending;
    assert.equal(app.snapshot.state, selected);
  }
});

test('Board Markdown emits trusted blocks and escapes each untrusted text leaf', () => {
  const source = [
    '# Heading ' + '\u0060x < y\u0060',
    '', '> *Quote*', '', '- first', '- second', '', '2. second', '3. third', '', '---', '',
    '| Item | Detail |', '| --- | --- |', '| <script> | <img> & "quoted" |',
    '', '~~~html', '<div>@all #1 & "copy this"</div>', '~~~',
    '', '[link](javascript:example) @candidate" data-provider="other" data-jump-seq="2"',
  ].join('\n');
  const html = formatMessageBody(source, { validSeqs: new Set([1, 2]), mentions: new Set(['candidate']) });
  for (const tag of ['h3', 'blockquote', 'em', 'ul', 'ol', 'hr', 'table', 'thead', 'td', 'pre']) {
    assert.match(html, new RegExp('<' + tag + '(?:>| )'));
  }
  assert.match(html, /<ol start="2">/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /data-copy-code/);
  assert.match(html, /<code>&lt;div&gt;@all #1 &amp; &quot;copy this&quot;&lt;\/div&gt;<\/code>/);
  assert.doesNotMatch(html, /<(img|script|a)\b|data-jump-seq="|data-provider="/);
});

test('Rejected candidates never expose an archived verification state in the summary', () => {
  const manifest = {
    swarm_id: 'rejected-fixture', bakeoff: {},
    attempts: [{ member: 'first', attempt_id: 'first-test', check_result: {
      verdict: 'rejected_test_tamper', patch_hash: 'archive-present',
    } }],
  };
  const [candidate] = bakeoffReport('', manifest, { summary: true }).candidates;
  assert.equal(candidate.patch_verified, false);
  assert.equal(getCandidatePresentation(candidate.check_result.verdict).label, 'Rejected · Protected files changed');
});

test('graph layout anchors the coordinator outside a five-worker ring and moves crowded labels', () => {
  const members = ['coordinator', 'alpha', 'bravo', 'charlie', 'delta', 'echo'].map((id) => ({ id }));
  const positions = computeLayout(members, [], 940, 500, new Map(), new Map(), false);
  for (const member of members.slice(1)) {
    assert.ok(positions.get('coordinator').y < positions.get(member.id).y);
  }
  const geometry = { start: { x: 40, y: 70 }, ctrl: { x: 140, y: 70 }, end: { x: 240, y: 70 } };
  const edges = [{ key: 'one', weight: 2 }, { key: 'two', weight: 27 }];
  const labels = placeEdgeCountLabels(edges, new Map(edges.map(({ key }) => [key, geometry])),
    new Map([['middle', { x: 140, y: 70, w: 12, h: 34 }]]), 280, 140);
  assert.equal(labels.size, 2);
  assert.ok(labels.get('one').x < 140);
  assert.ok(labels.get('two').x > 140);
  assert.equal(labels.get('two').text, '27');
});
