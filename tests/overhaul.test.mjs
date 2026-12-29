import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  computeProviderTotals,
  extractMentions,
  extractStopDirective,
} from "../src/board.mjs";
import { executeToolCall, handleMcpMessage } from "../src/mcp_server.mjs";
import { resolveRouteSpec } from "../src/planner.mjs";
import {
  classifyProviderError,
  createStreamParser,
  getFailoverRoute,
  runProviderTurn,
} from "../src/runners.mjs";
import { readDaemonInfo, startServer } from "../src/server.mjs";
import { SwarmEngine } from "../src/swarm_engine.mjs";
import { prepareWorkspace } from "../src/worktrees.mjs";

delete process.env.CROSS_SWARM_DEPTH;

const tempDirs = [];
function makeTempDir(prefix = "xswarm-overhaul-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("Cross-Swarm P0/P1 Overhaul Regressions", () => {
  it("parses native AGY stream-json (event.event envelope, conversation_id, cache_read_tokens, errors)", () => {
    const activities = [];
    const parser = createStreamParser("agy", (act) => activities.push(act));
    parser.push(JSON.stringify({
      event: "init",
      conversation_id: "agy-conv-42",
      init: { model: "gemini-4-neon-high" },
    }));
    parser.push(JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "agy-conv-42",
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Hello ",
      },
    }));
    parser.push(JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "agy-conv-42",
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "peer!",
      },
    }));
    parser.push(JSON.stringify({
      event: "result",
      result: {
        conversation_id: "agy-conv-42",
        status: "SUCCESS",
        response: "@sol-core Verified native AGY stream!",
        num_turns: 4,
        usage: {
          input_tokens: 8000,
          cache_read_tokens: 22000,
          output_tokens: 210,
        },
      },
    }));

    const out = parser.result();
    assert.equal(out.sessionId, "agy-conv-42");
    assert.equal(out.text, "@sol-core Verified native AGY stream!");
    assert.equal(out.turns, 4);
    assert.deepEqual(out.tokens, { input: 30000, cache_read: 22000, output: 210 });
    assert.equal(out.error, "");
    assert.ok(activities.some((a) => a.kind === "status"));

    const errParser = createStreamParser("agy");
    errParser.push(JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        error: "invalid model selection",
        finished_reason: "error",
      },
    }));
    assert.equal(errParser.result().error, "invalid model selection");
  });

  it("never auto-completes on Post #1 or backticked/instructional [done] prose", () => {
    const homeDir = makeTempDir();
    let calls = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async () => {
        calls++;
        return {
          ok: true,
          rc: 0,
          sessionId: "s-1",
          text: "Finished Round 1 without closing.",
          tokens: { input: 10, cache_read: 0, output: 5 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    assert.equal(extractStopDirective("Do NOT emit [done] in Round 1.").stop, false);
    assert.equal(extractStopDirective("Close with `[pass_clean] [done]` when verified.").stop, false);
    assert.equal(extractStopDirective("All checks passed.\n[pass_clean] [done]").stop, true);
    assert.deepEqual(
      extractMentions(
        "See `@sol` and `[done]` and `npm install @sol/pkg` in prose; real mention @fable\n```\n@sol\n[done]\n```",
        ["sol", "fable"],
      ),
      { mentions: ["sol", "fable"], all: false, channelMentions: [], tags: [] },
    );
    assert.deepEqual(
      extractMentions(
        "Code only: `const x = '@sol'` and ```\n@fable\n[done]\n``` and avoid `@all`",
        ["sol", "fable"],
      ),
      { mentions: [], all: false, channelMentions: [], tags: [] },
    );

    const swarm = engine.createSwarm({
      title: "Kickoff Safety",
      cwd: homeDir,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "@sol Do NOT emit [done] or [pass_clean] in Round 1!",
    });

    assert.notEqual(swarm.status, "completed");
    return engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 2000, waitForIdle: true }).then((res) => {
      assert.equal(calls, 1, "worker must run despite kickoff mentioning [done]");
      assert.notEqual(res.state.status, "completed");
      engine.shutdown();
    });
  });

  it("separates CLI internal tool steps (num_turns) from board max_rounds budget and supports extend_rounds", async () => {
    const homeDir = makeTempDir();
    let round = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        round++;
        const isFable = /You are @?fable|"self":\["fable"/i.test(prompt);
        if (isFable && round === 1) {
          return {
            ok: true,
            rc: 0,
            sessionId: "claude-1",
            text: "@sol Found 3 bugs. Can you verify line 42?",
            tokens: { input: 1000, cache_read: 500, output: 100 },
            turns: 25, // 25 internal Claude tool calls!
            wallMs: 20,
            error: "",
          };
        }
        return {
          ok: true,
          rc: 0,
          sessionId: "codex-1",
          text: "@fable Confirmed line 42 and fixed it. [pass_clean]",
          tokens: { input: 500, cache_read: 200, output: 50 },
          turns: 1,
          wallMs: 10,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Rounds vs Tool Steps",
      cwd: homeDir,
      max_rounds: 3,
      max_concurrent: 1,
      members: [
        { name: "fable", provider: "claude", model: "claude-fable-5-2", role: "critic" },
        { name: "sol", provider: "codex", model: "gpt-6.2-sol", role: "verifier" },
      ],
      initial_brief: "@fable Audit the repo and tag @sol.",
    });

    const res = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 4000, waitForIdle: true });
    assert.equal(res.state.members.fable.board_turns, 1);
    assert.equal(res.state.members.fable.provider_steps, 25);
    assert.equal(res.state.members.sol.board_turns, 1, "Sol must still wake after Fable's 25-step Turn 1!");
    assert.equal(res.state.status, "completed");

    const extended = engine.extendRounds(swarm.id, { delta: 10 });
    assert.equal(extended.max_rounds, 13);
    engine.shutdown();
  });

  it("never loses an in-flight peer question when recipient posts its Turn 1 reply", async () => {
    const homeDir = makeTempDir();
    const seenPromptsByA = [];
    let releaseA1;
    const a1Gate = new Promise((resolve) => { releaseA1 = resolve; });

    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        if (/You are @?alpha|"self":\["alpha"/i.test(prompt)) {
          seenPromptsByA.push(prompt);
          if (seenPromptsByA.length === 1) {
            await a1Gate;
            return {
              ok: true,
              rc: 0,
              sessionId: "a-1",
              text: "Alpha initial status update.",
              tokens: { input: 50, cache_read: 0, output: 20 },
              turns: 1,
              wallMs: 10,
              error: "",
            };
          }
          return {
            ok: true,
            rc: 0,
            sessionId: "a-1",
            text: "@beta Answered your critical in-flight question!",
            tokens: { input: 50, cache_read: 30, output: 20 },
            turns: 1,
            wallMs: 10,
            error: "",
          };
        }
        return {
          ok: true,
          rc: 0,
          sessionId: "b-1",
          text: "Beta acknowledged. [pass_clean]",
          tokens: { input: 20, cache_read: 0, output: 10 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "In-Flight Peer Question",
      cwd: homeDir,
      max_rounds: 6,
      max_concurrent: 2,
      members: [
        { name: "alpha", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "beta", provider: "mock", model: "mock-sim-1", role: "verifier" },
      ],
      initial_brief: "@alpha Start working.",
    });

    // Wait briefly so alpha starts Turn 1, then beta posts #2 asking @alpha while alpha is in flight.
    await new Promise((r) => setTimeout(r, 40));
    engine.postMessage(swarm.id, {
      agent: "beta",
      text: "@alpha CRITICAL_INFLIGHT_QUESTION: Did you check mutex safety?",
    });
    releaseA1();

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 2, timeoutMs: 4000, waitForIdle: true });
    assert.equal(seenPromptsByA.length, 2, "alpha must run Turn 2 after requeue");
    assert.match(seenPromptsByA[1], /CRITICAL_INFLIGHT_QUESTION/, "alpha Turn 2 must receive the in-flight peer question!");
    assert.equal(settled.state.status, "completed");
    engine.shutdown();
  });

  it("auto-fails over on Codex auth expiry with loud persistent alert, system post, preserved unread brief, and separated provider usage", async () => {
    const homeDir = makeTempDir();
    const executed = [];

    const engine = new SwarmEngine({
      homeDir,
      probeProviders: () => ({
        codex: { available: true, bin: "codex.js" },
        agy: { available: true, bin: "agy.exe" },
        claude: { available: true, bin: "claude.exe" },
        mock: { available: true, bin: "builtin:mock" },
      }),
      runProviderTurn: async ({ provider, model, prompt }) => {
        executed.push({ provider, model, prompt });
        if (provider === "codex") {
          const msg = "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.";
          return {
            ok: false,
            rc: 1,
            sessionId: null,
            text: "",
            tokens: { input: 100, cache_read: 0, output: 0 },
            turns: 1,
            wallMs: 15,
            error: msg,
            errorCode: "auth_expired",
            errorInfo: classifyProviderError("codex", msg, 1),
          };
        }
        return {
          ok: true,
          rc: 0,
          sessionId: "agy-fallback-1",
          text: "Fallback Neon completed the audit! [done]",
          tokens: { input: 900, cache_read: 400, output: 80 },
          turns: 1,
          wallMs: 25,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Auto-Failover Test",
      cwd: homeDir,
      failover_policy: "auto",
      members: [
        { name: "sol", tier: "sol-high", role: "builder" },
      ],
      initial_brief: "@sol IMPORTANT_TASK_PAYLOAD verify failover continuity",
    });

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 4000, waitForIdle: true });
    assert.equal(executed.length, 2);
    assert.equal(executed[0].provider, "codex");
    assert.equal(executed[1].provider, "agy");
    assert.match(executed[1].prompt, /IMPORTANT_TASK_PAYLOAD/, "Fallback model must still receive the unconsumed brief!");
    assert.equal(settled.state.status, "completed");

    // Persistent alert must remain active even after auto-failover succeeded!
    assert.equal(settled.provider_alerts.length, 1);
    const alert = settled.provider_alerts[0];
    assert.equal(alert.kind, "auth_expired");
    assert.equal(alert.provider, "codex");
    assert.equal(alert.fix_command, "codex login");
    assert.equal(alert.auto_failed_over, true);
    assert.match(alert.to_route, /^agy\/gemini-4-neon-high/);

    // Member preserves failover metadata.
    assert.equal(settled.state.members.sol.failover.from_provider, "codex");
    assert.equal(settled.state.members.sol.failover.to_provider, "agy");

    // System board post alerts human readers too.
    assert.ok(settled.messages.some((m) => m.agent === "system" && m.tags.includes("failover") && /codex login/.test(m.text)));

    // Provider usage stays separated between codex and agy!
    const totals = computeProviderTotals(settled.state);
    assert.equal(totals.codex.input, 100);
    assert.equal(totals.agy.input, 900);

    // Acknowledge alert via engine clears active alerts.
    engine.acknowledgeAlert(swarm.id, alert.id);
    assert.equal(engine.getActiveAlerts(swarm.id).length, 0);
    engine.shutdown();
  });

  it("normalizes tier shorthands passed in model field and handles 0-commit git worktree fallback", () => {
    const sol = resolveRouteSpec({ provider: "codex", model: "sol-xhigh" });
    assert.deepEqual(sol, { provider: "codex", model: "gpt-6.2-sol", effort: "xhigh", tier: "sol-xhigh" });

    const fable = resolveRouteSpec({ provider: "claude", model: "fable-high" });
    assert.deepEqual(fable, { provider: "claude", model: "claude-fable-5-2", effort: "high", tier: "fable-high" });

    const emptyRepo = makeTempDir("xswarm-empty-git-");
    spawnSync("git", ["init"], { cwd: emptyRepo, encoding: "utf8" });
    const ws = prepareWorkspace({ cwd: emptyRepo, swarmId: "sw-zero", memberName: "sol", isolation: "worktree", homeDir: makeTempDir() });
    assert.equal(ws.worktree, null);
    assert.match(ws.fallbackReason, /no commits yet/i);
  });

  it("enforces Origin/Host/Content-Type security and proxies MCP calls to live daemon", async () => {
    const homeDir = makeTempDir();
    const uiDir = makeTempDir();
    fs.writeFileSync(path.join(uiDir, "index.html"), "<h1>UI</h1>", "utf8");

    const daemonEngine = new SwarmEngine({ homeDir });
    const started = await startServer(daemonEngine, {
      port: 0,
      host: "127.0.0.1",
      uiDir,
      registerDaemon: true,
    });

    try {
      const daemonInfo = readDaemonInfo(homeDir);
      assert.equal(daemonInfo.url, started.url);
      assert.equal(daemonInfo.token, started.token);

      // 1. Block cross-site Origin
      const evilOriginRes = await fetch(`${started.url}/api/swarms`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ title: "CSRF" }),
      });
      assert.equal(evilOriginRes.status, 403);

      // 2. Block text/plain no-preflight CSRF body
      const textPlainRes = await fetch(`${started.url}/api/swarms`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ title: "CSRF" }),
      });
      assert.equal(textPlainRes.status, 415);

      // 3. MCP server running with a DIFFERENT engine instance proxies through live daemon!
      const mcpLocalEngine = new SwarmEngine({ homeDir });
      const createRes = await handleMcpMessage(
        mcpLocalEngine,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "xswarm_create",
            arguments: {
              title: "Proxied Daemon Swarm",
              cwd: homeDir,
              pattern: "focused",
              use_mock: true,
              auto_start: false,
            },
          },
        },
        { useDaemonProxy: true },
      );
      assert.equal(createRes.result.isError, false);
      const created = JSON.parse(createRes.result.content[0].text);
      assert.ok(created.swarm.id);

      // Daemon's engine sees it and controls it seamlessly
      const ctrlRes = await handleMcpMessage(
        mcpLocalEngine,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "xswarm_control",
            arguments: {
              swarm_id: created.swarm.id,
              action: "extend_rounds",
              delta: 5,
            },
          },
        },
        { useDaemonProxy: true },
      );
      assert.equal(ctrlRes.result.isError, false);
      const extended = JSON.parse(ctrlRes.result.content[0].text);
      assert.equal(extended.state.max_rounds, 13);
      mcpLocalEngine.shutdown();
    } finally {
      daemonEngine.shutdown();
      await new Promise((resolve) => started.server.close(resolve));
    }
  });

  it("picks cost-conscious cross-provider failover routes", () => {
    const avail = {
      codex: { available: true },
      agy: { available: true },
      claude: { available: true },
      mock: { available: true },
    };
    const fromSol = getFailoverRoute({ provider: "codex", model: "gpt-6.2-sol", effort: "high" }, { availableProviders: avail });
    assert.equal(fromSol.provider, "agy");
    assert.equal(fromSol.tier, "neon-high");
    assert.equal(fromSol.costDelta, "higher");

    const fromSolWhenAgyDown = getFailoverRoute(
      { provider: "codex", model: "gpt-6.2-sol", effort: "high" },
      { availableProviders: avail, excludedProviders: new Set(["agy"]) },
    );
    assert.equal(fromSolWhenAgyDown.provider, "claude");
    assert.equal(fromSolWhenAgyDown.tier, "sonnet-high");
    assert.equal(fromSolWhenAgyDown.costDelta, "higher");

    const fromNeon = getFailoverRoute({ provider: "agy", model: "gemini-4-neon-high", effort: "high" }, { availableProviders: avail });
    assert.equal(fromNeon.provider, "codex");
    assert.equal(fromNeon.tier, "astra-high");
    assert.equal(fromNeon.costDelta, "lower");

    const fromFable = getFailoverRoute({ provider: "claude", model: "claude-fable-5-2", effort: "high" }, { availableProviders: avail });
    assert.equal(fromFable.provider, "codex");
    assert.equal(fromFable.tier, "astra-high");
    assert.equal(fromFable.costDelta, "lower");

    const fromOpus = getFailoverRoute({ provider: "claude", model: "claude-opus-5-6", effort: "high" }, { availableProviders: avail });
    assert.equal(fromOpus.provider, "agy");
    assert.equal(fromOpus.tier, "opus-overflow");
    assert.equal(fromOpus.costDelta, "same");

    const fromOpusMedium = getFailoverRoute({ provider: "claude", model: "claude-opus-5-6", effort: "medium" }, { availableProviders: avail });
    assert.equal(fromOpusMedium.provider, "codex");
    assert.equal(fromOpusMedium.tier, "astra-high");
    assert.equal(fromOpusMedium.costDelta, "lower");

    const fromOpusXhigh = getFailoverRoute({ provider: "claude", model: "claude-opus-5-6", effort: "xhigh" }, { availableProviders: avail });
    assert.equal(fromOpusXhigh.provider, "codex");
    assert.equal(fromOpusXhigh.tier, "astra-xhigh");
    assert.equal(fromOpusXhigh.costDelta, "lower");

    const fromOpusMax = getFailoverRoute({ provider: "claude", model: "claude-opus-5-6", effort: "max" }, { availableProviders: avail });
    assert.equal(fromOpusMax.provider, "codex");
    assert.equal(fromOpusMax.tier, "astra-xhigh");
    assert.equal(fromOpusMax.costDelta, "lower");
  });

  it("auto-bumps max_rounds by +12 when coordinator posts a follow-up at the cap", async () => {
    const homeDir = makeTempDir();
    let calls = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async () => {
        calls++;
        return {
          ok: true,
          rc: 0,
          sessionId: "s-auto",
          text: calls === 1 ? "Initial pass complete." : "Follow-up pass complete. [done]",
          tokens: { input: 20, cache_read: 0, output: 10 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Coordinator Auto-Bump",
      cwd: homeDir,
      max_rounds: 1,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "@sol Run pass 1.",
    });

    await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 2000, waitForIdle: true });
    assert.equal(calls, 1);

    // Coordinator posts a follow-up at max_rounds=1 -> must auto-bump to 13 and wake @sol!
    engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "@sol Now run pass 2.",
    });
    const res = await engine.waitForUpdate(swarm.id, { sinceSeq: 3, timeoutMs: 2000, waitForIdle: true });
    assert.equal(calls, 2);
    assert.equal(res.state.max_rounds, 13);
    assert.equal(res.state.status, "completed");
    engine.shutdown();
  });

  it("dampens 2-peer ping-pong loops after 4 alternating turns without a third speaker", async () => {
    const homeDir = makeTempDir();
    let turns = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        turns++;
        const isA = /You are alpha|you are @alpha/i.test(prompt);
        return {
          ok: true,
          rc: 0,
          sessionId: isA ? "a" : "b",
          text: isA ? "@beta Agreed, looks great!" : "@alpha Agreed right back!",
          tokens: { input: 20, cache_read: 0, output: 10 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Ping Pong Dampening",
      cwd: homeDir,
      max_rounds: 20,
      max_concurrent: 1,
      members: [
        { name: "alpha", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "beta", provider: "mock", model: "mock-sim-1", role: "reviewer" },
      ],
      initial_brief: "@alpha Start discussion with @beta.",
    });

    const res = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 3000, waitForIdle: true });
    assert.equal(turns, 4, `Expected ping-pong to dampen at 4 alternating turns, got ${turns}`);
    assert.ok(res.events.some((e) => e.type === "ping_pong_dampened"));
    engine.shutdown();
  });

  it("v2.2 P0 security: blocks cross-port loopback Origin, text/plain;application/json, empty-body CSRF, and serves CSP + /api/health", async () => {
    const homeDir = makeTempDir();
    const uiDir = makeTempDir();
    fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><h1>UI</h1>", "utf8");
    const engine = new SwarmEngine({ homeDir });
    const started = await startServer(engine, { port: 0, host: "127.0.0.1", uiDir });
    try {
      // Zero-I/O health endpoint
      const health = await fetch(`${started.url}/api/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).ok, true);

      // Static HTML serves CSP + X-Frame-Options
      const htmlRes = await fetch(`${started.url}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
      assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");

      // Cross-port loopback Origin blocked (403)
      const crossPort = await fetch(`${started.url}/api/swarms`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: `http://localhost:${started.port === 3000 ? 3001 : 3000}`,
        },
        body: JSON.stringify({ title: "Cross-Port CSRF" }),
      });
      assert.equal(crossPort.status, 403);

      // text/plain;application/json CSRF bypass blocked (415)
      const fakeCt = await fetch(`${started.url}/api/swarms`, {
        method: "POST",
        headers: { "Content-Type": "text/plain;application/json" },
        body: JSON.stringify({ title: "Fake CT" }),
      });
      assert.equal(fakeCt.status, 415);

      // Empty-body POST without Content-Type blocked (415)
      const emptyDemo = await fetch(`${started.url}/api/swarms/demo`, { method: "POST" });
      assert.equal(emptyDemo.status, 415);
    } finally {
      engine.shutdown();
      await new Promise((resolve) => started.server.close(resolve));
    }
  });

  it("v2.2 P1 completion queue leak: late worker post after [done] does not stall wait_for_idle", async () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const swarm = engine.createSwarm({
      title: "Completion Queue Safety",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "neon", provider: "mock", model: "mock-sim-1", role: "verifier" },
      ],
    });
    engine.postMessage(swarm.id, { agent: "coordinator", text: "@sol @neon start", wake: false });
    engine.postMessage(swarm.id, { agent: "neon", text: "All checks verified.\n[done]" });
    const afterDone = engine.store.loadMembers(swarm.id);
    assert.equal(afterDone.status, "completed");
    assert.equal(afterDone.closed_by, "neon");
    assert.equal(afterDone.closed_seq, 2);

    // Late post from Sol after completion must NOT enqueue stale wakes or hang waitForUpdate!
    engine.postMessage(swarm.id, { agent: "sol", text: "@neon Late confirmation post." });
    const waited = await engine.waitForUpdate(swarm.id, {
      sinceSeq: 1,
      timeoutMs: 1000,
      waitForIdle: true,
    });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.reason, "completed");
    engine.shutdown();
  });

  it("v2.2 P1 contiguous unread cursor, model_invalid classification, failover_policy pause, and effort-aware tier matching", async () => {
    // 1. model_invalid matches before generic cli_missing
    assert.equal(classifyProviderError("codex", "model not found: foo", 1).code, "model_invalid");

    // 2. effort-aware tier matching
    const xhigh = resolveRouteSpec({ provider: "codex", model: "gpt-6.2-sol", effort: "xhigh" });
    assert.equal(xhigh.tier, "sol-xhigh");

    // 3. contiguous unread cursor (>200 messages never skips #201..#205)
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async () => ({
        ok: true,
        rc: 0,
        sessionId: "s-big",
        text: "Processed first 200.",
        tokens: { input: 50, cache_read: 0, output: 10 },
        turns: 1,
        wallMs: 5,
        error: "",
      }),
    });
    const swarm = engine.createSwarm({
      title: "Large Backlog Cursor",
      cwd: homeDir,
      auto_start: false,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
    });
    for (let i = 1; i <= 205; i++) {
      engine.store.appendMessage(swarm.id, { agent: "coordinator", text: `Msg ${i}` });
    }
    engine._enqueueMember(swarm.id, "sol", 205);
    engine._drainQueue(swarm.id);
    await engine.waitForUpdate(swarm.id, { sinceSeq: 205, timeoutMs: 3000, waitForIdle: true });
    const st = engine.store.loadMembers(swarm.id);
    assert.equal(st.members.sol.last_read_seq, 205, "Wake at #205 must be delivered without stranding at #200");

    // 4. failover_policy: "pause" pauses the failed member instead of rerouting
    const pauseEngine = new SwarmEngine({
      homeDir: makeTempDir(),
      runProviderTurn: async () => ({
        ok: false,
        rc: 1,
        sessionId: null,
        text: "",
        tokens: { input: 0, cache_read: 0, output: 0 },
        turns: 1,
        wallMs: 5,
        error: "Your refresh token has expired.",
        errorCode: "auth_expired",
        errorInfo: classifyProviderError("codex", "Your refresh token has expired.", 1),
      }),
    });
    const pSwarm = pauseEngine.createSwarm({
      title: "Pause Policy",
      cwd: homeDir,
      failover_policy: "pause",
      members: [{ name: "sol", tier: "sol-high", role: "builder" }],
      initial_brief: "@sol test pause policy",
    });
    await pauseEngine.waitForUpdate(pSwarm.id, { sinceSeq: 1, timeoutMs: 2000, waitForIdle: true });
    const pState = pauseEngine.store.loadMembers(pSwarm.id);
    assert.equal(pState.members.sol.status, "paused");
    assert.equal(pState.members.sol.provider, "codex");
    assert.equal(pauseEngine.getActiveAlerts(pSwarm.id).length, 1);

    engine.shutdown();
    pauseEngine.shutdown();
  });

  it("v2.2 P1 Stop -> Retry serialization never overlaps active runs and preserves cancelled usage", async () => {
    const homeDir = makeTempDir();
    let inFlight = 0;
    let peakInFlight = 0;
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ signal }) => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          if (signal && !signal.aborted && releaseFirst) {
            const gate = firstGate;
            releaseFirst = null;
            await new Promise((resolve) => {
              signal.addEventListener("abort", () => setTimeout(resolve, 40), { once: true });
              gate.then(resolve);
            });
            return {
              ok: false,
              rc: 130,
              sessionId: null,
              text: "",
              tokens: { input: 333, cache_read: 100, output: 12 },
              turns: 0,
              wallMs: 45,
              error: "Provider turn cancelled",
            };
          }
          return {
            ok: true,
            rc: 0,
            sessionId: "s-retry",
            text: "Clean retry reply. [done]",
            tokens: { input: 200, cache_read: 0, output: 20 },
            turns: 1,
            wallMs: 10,
            error: "",
          };
        } finally {
          inFlight--;
        }
      },
    });

    const swarm = engine.createSwarm({
      title: "Serialized Stop Retry",
      cwd: homeDir,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "@sol start work",
    });

    await new Promise((r) => setTimeout(r, 30));
    engine.stopMember(swarm.id, "sol");
    engine.retryMember(swarm.id, "sol");

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 4000, waitForIdle: true });
    assert.equal(peakInFlight, 1, "Stop -> Retry must never overlap two runs for the same member");
    assert.equal(settled.state.status, "completed");
    assert.equal(settled.state.members.sol.tokens.input, 533, "Must preserve 333 cancelled tokens + 200 retry tokens");
    engine.shutdown();
  });
});

describe("Cross-Swarm v2.3 P1/P2 Regression & Delta Poll Fixes", () => {
  it("P1-1: wake at #206 behind 205 unread posts delivers both kickoff #1 and #206 without stranding", async () => {
    const homeDir = makeTempDir();
    let capturedPrompt = "";
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          ok: true,
          rc: 0,
          sessionId: "s-206",
          text: "Saw kickoff and #206 assignment. [done]",
          tokens: { input: 50, cache_read: 0, output: 10 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Large Backlog Wake",
      cwd: homeDir,
      auto_start: false,
      members: [{ name: "worker", provider: "mock", model: "mock-sim-1", role: "builder" }],
    });

    // Post #1 kickoff, then #2..#205 non-waking chatter
    engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "KICKOFF_TOKEN_001: initial mission rules.",
      wake: false,
    });
    for (let i = 2; i <= 205; i++) {
      engine.postMessage(swarm.id, {
        agent: "coordinator",
        text: `Chatter post #${i} ${"x".repeat(120)}`,
        wake: false,
      });
    }
    // Wake at #206
    engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "@worker WAKE_TOKEN_206 execute final check now",
      wake: true,
    });

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 206, timeoutMs: 4000, waitForIdle: true });
    assert.equal(settled.state.status, "completed");
    assert.ok(capturedPrompt.includes("KICKOFF_TOKEN_001"), "Worker must see kickoff #1");
    assert.ok(capturedPrompt.includes("WAKE_TOKEN_206"), "Worker must see its #206 wake");
    assert.equal(settled.state.members.worker.last_read_seq, 206, "Cursor advances cleanly to #206");
    engine.shutdown();
  });

  it("P1-2: server/MCP xswarm_read filters channel before limit, returns cursor/has_more, and keeps full graph on since > 0", async () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const swarm = engine.createSwarm({
      title: "Channel & Graph Parity",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "fable", provider: "mock", model: "mock-sim-1", role: "breaker" },
      ],
    });

    // #1 kickoff, #2 on #security, #3-#5 on #main
    engine.postMessage(swarm.id, { agent: "coordinator", text: "@sol @fable kickoff", wake: false });
    engine.postMessage(swarm.id, { agent: "sol", text: "@fable security finding", channel: "security", wake: false });
    engine.postMessage(swarm.id, { agent: "fable", text: "@sol main post 1", channel: "main", wake: false });
    engine.postMessage(swarm.id, { agent: "sol", text: "main post 2", channel: "main", wake: false });
    engine.postMessage(swarm.id, { agent: "fable", text: "main post 3", channel: "main", wake: false });

    const started = await startServer(engine, { port: 0, host: "127.0.0.1", registerDaemon: true });
    try {
      const secRes = await executeToolCall(
        engine,
        "xswarm_read",
        {
          swarm_id: swarm.id,
          channel: "security",
          limit: 2,
        },
        { useDaemonProxy: true },
      );
      assert.equal(secRes.messages.length, 1, "Must return #security message even when >limit #main posts follow");
      assert.equal(secRes.messages[0].seq, 2);
      assert.equal(secRes.has_more, false);
      assert.equal(secRes.cursor, 2);
      assert.equal(secRes.head, 5);

      const incRes = await executeToolCall(
        engine,
        "xswarm_read",
        {
          swarm_id: swarm.id,
          since: 3,
          limit: 1,
        },
        { useDaemonProxy: true },
      );
      assert.equal(incRes.messages.length, 1);
      assert.equal(incRes.cursor, 4);
      assert.equal(incRes.has_more, true);
      assert.ok(incRes.graph.edges.length >= 2, "Graph must reflect full board edges even when since > 0");
    } finally {
      started.server.closeAllConnections?.();
      await new Promise((r) => started.server.close(r));
      engine.shutdown();
    }
  });

  it("P1-3: resolveRouteSpec resolves model-only Claude/Gemini IDs and effort edge cases accurately", () => {
    const fable = resolveRouteSpec({ model: "claude-fable-5-2" });
    assert.equal(fable.provider, "claude");
    assert.equal(fable.model, "claude-fable-5-2");
    assert.equal(fable.effort, "high");
    assert.equal(fable.tier, "fable-high");

    const neon = resolveRouteSpec({ model: "gemini-4-neon-xhigh" });
    assert.equal(neon.provider, "agy");
    assert.equal(neon.model, "gemini-4-neon-xhigh");
    assert.equal(neon.tier, "neon-xhigh");

    const emptyEffort = resolveRouteSpec({ provider: "codex", model: "gpt-6.2-sol", effort: "" });
    assert.equal(emptyEffort.effort, "high");
    assert.equal(emptyEffort.tier, "sol-high");

    const uncatalogedEffort = resolveRouteSpec({ provider: "codex", model: "gpt-6.2-sol", effort: "low" });
    assert.equal(uncatalogedEffort.effort, "low");
    assert.equal(uncatalogedEffort.tier, "");
  });

  it("P1-4: resolveLiveDaemon verifies HMAC identity without leaking token and recovers from Windows PID reuse", async () => {
    const { resolveLiveDaemon, daemonInfoPath } = await import("../src/daemon_client.mjs");
    const homeDir = makeTempDir();

    // 1. Foreign HTTP 200 server must NEVER receive X-Cross-Swarm-Token or hijack MCP
    let sawToken = false;
    const foreignServer = http.createServer((req, res) => {
      if (req.headers["x-cross-swarm-token"]) sawToken = true;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>unrelated dev server</html>");
    });
    await new Promise((r) => foreignServer.listen(0, "127.0.0.1", r));
    const foreignPort = foreignServer.address().port;
    fs.writeFileSync(
      daemonInfoPath(homeDir),
      JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${foreignPort}`,
        token: "secret-daemon-token",
      }),
    );

    try {
      const resolved = await resolveLiveDaemon(homeDir);
      assert.equal(resolved, null, "Foreign 200 server must fail HMAC identity check");
      assert.equal(sawToken, false, "Health probe must NEVER send X-Cross-Swarm-Token");
      assert.equal(fs.existsSync(daemonInfoPath(homeDir)), false, "Stale daemon.json should be cleaned up");
    } finally {
      foreignServer.closeAllConnections?.();
      await new Promise((r) => foreignServer.close(r));
    }

    // 2. Dead socket + alive PID (simulates OS PID reuse after crash) must NOT brick MCP
    const closedProbe = http.createServer();
    await new Promise((r) => closedProbe.listen(0, "127.0.0.1", r));
    const deadPort = closedProbe.address().port;
    await new Promise((r) => closedProbe.close(r));
    fs.writeFileSync(
      daemonInfoPath(homeDir),
      JSON.stringify({
        pid: process.pid,
        url: `http://127.0.0.1:${deadPort}`,
        token: "stale-token",
      }),
    );
    const afterPidReuse = await resolveLiveDaemon(homeDir);
    assert.equal(afterPidReuse, null, "ECONNREFUSED + alive PID must fall back cleanly instead of bricking");
  });

  it("P2: already-aborted waitForUpdate does not throw TDZ ReferenceError", async () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const swarm = engine.createSwarm({
      title: "Pre-aborted Wait",
      cwd: homeDir,
      auto_start: false,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "hi",
    });
    const ac = new AbortController();
    ac.abort();
    const res = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 2000, signal: ac.signal });
    assert.equal(res.timedOut, true);
    assert.equal(res.reason, "cancelled");
    engine.shutdown();
  });

  it("P2: HTTP 413 on 3 MB Content-Length & 3 MB chunked returns readable 413; Sec-Fetch-Site allows deep links; HTTP strips control tags & deduplicates idempotency_key", async () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const swarm = engine.createSwarm({
      title: "HTTP v2.3 Hardening",
      cwd: homeDir,
      auto_start: false,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "start",
    });
    const started = await startServer(engine, { port: 0, host: "127.0.0.1", registerDaemon: false });

    try {
      // 3 MB Content-Length -> readable 413
      const bigBody = JSON.stringify({ task: "a".repeat(3 * 1024 * 1024) });
      const resCL = await new Promise((resolve, reject) => {
        const req = http.request(
          `${started.url}/api/recommend`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(bigBody),
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end(bigBody);
      });
      assert.equal(resCL, 413, "3 MB Content-Length upload must return readable HTTP 413");

      // 3 MB chunked -> readable 413
      const resChunked = await new Promise((resolve, reject) => {
        const req = http.request(
          `${started.url}/api/recommend`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", (err) => {
          // Ignore write-side EPIPE/ECONNRESET if response already arrived
          if (!req.res) reject(err);
        });
        req.on("response", (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        const chunk = "b".repeat(256 * 1024);
        req.write('{"task":"');
        for (let i = 0; i < 12; i++) req.write(chunk);
        req.end('"}');
      });
      assert.equal(resChunked, 413, "3 MB chunked upload must return readable HTTP 413");

      // Sec-Fetch-Site: cross-site top-level navigation to /?swarm=... allowed; /api/* blocked
      // (Use http.request so undici fetch doesn't overwrite Sec-Fetch-Mode to "cors".)
      const navStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          `${started.url}/?swarm=${swarm.id}`,
          {
            method: "GET",
            headers: {
              "Sec-Fetch-Site": "cross-site",
              "Sec-Fetch-Mode": "navigate",
              "Sec-Fetch-Dest": "document",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(navStatus, 200, "Cross-site top-level document deep link must open");

      const apiCrossStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          `${started.url}/api/swarms`,
          {
            method: "GET",
            headers: {
              "Sec-Fetch-Site": "cross-site",
              "Sec-Fetch-Mode": "cors",
              "Sec-Fetch-Dest": "empty",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(apiCrossStatus, 403, "Cross-site /api/* request must stay blocked");

      // HTTP-supplied control tag ["done"] must be stripped and NOT complete the swarm
      const msgRes = await fetch(`${started.url}/api/swarms/${swarm.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
        body: JSON.stringify({
          agent: "coordinator",
          text: "Ordinary status update",
          tags: ["done", "brief", "custom-tag"],
          idempotency_key: "idem-key-1",
          wake: false,
        }),
      });
      assert.equal(msgRes.status, 201);
      const msgData = await msgRes.json();
      assert.deepEqual(msgData.message.tags, ["custom-tag"]);
      assert.notEqual(engine.getSnapshot(swarm.id).state.status, "completed");

      // Replaying same idempotency_key returns original message without duplicating
      const dupRes = await fetch(`${started.url}/api/swarms/${swarm.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
        body: JSON.stringify({
          agent: "coordinator",
          text: "Ordinary status update",
          idempotency_key: "idem-key-1",
          wake: false,
        }),
      });
      const dupData = await dupRes.json();
      assert.equal(dupData.message.seq, msgData.message.seq);
    } finally {
      started.server.closeAllConnections?.();
      await new Promise((r) => started.server.close(r));
      engine.shutdown();
    }
  });

  it("P2: idempotent completion, provider-pause preservation on resumeSwarm, URL ping-pong dampening, and delta wait payload size", async () => {
    const homeDir = makeTempDir();
    let failCount = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ provider }) => {
        if (provider === "codex") {
          failCount++;
          return {
            ok: false,
            rc: 1,
            sessionId: null,
            text: "",
            tokens: { input: 0, cache_read: 0, output: 0 },
            turns: 1,
            wallMs: 5,
            error: "401 Unauthorized: token expired",
            errorCode: "auth_expired",
          };
        }
        return {
          ok: true,
          rc: 0,
          sessionId: "s-ok",
          text: `See http://127.0.0.1:4789/?view=1 for details`,
          tokens: { input: 10, cache_read: 0, output: 5 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    // 1. Idempotent completion
    const sComp = engine.createSwarm({
      title: "Idempotent Close",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "alpha", provider: "mock", model: "mock-sim-1", role: "verifier" },
        { name: "beta", provider: "mock", model: "mock-sim-1", role: "verifier" },
      ],
    });
    engine.postMessage(sComp.id, { agent: "coordinator", text: "Kickoff", wake: false });
    engine.postMessage(sComp.id, { agent: "alpha", text: "Verified clean.\n[done]", wake: true });
    engine.postMessage(sComp.id, { agent: "beta", text: "Late signoff.\n[done]", wake: true });
    const compState = engine.getSnapshot(sComp.id).state;
    assert.equal(compState.closed_by, "alpha");
    assert.equal(compState.closed_seq, 2);

    // 2. resumeSwarm must NOT re-dispatch a member paused by failover_policy: "pause"
    const sPause = engine.createSwarm({
      title: "Pause Policy Resume",
      cwd: homeDir,
      failover_policy: "pause",
      members: [{ name: "broken", provider: "codex", model: "gpt-6.2-sol", role: "builder" }],
      initial_brief: "@broken run",
    });
    await engine.waitForUpdate(sPause.id, { sinceSeq: 1, timeoutMs: 3000, waitForIdle: true });
    assert.equal(failCount, 1);
    assert.equal(engine.getSnapshot(sPause.id).state.members.broken.pause_reason, "provider_error");
    engine.pauseSwarm(sPause.id);
    engine.resumeSwarm(sPause.id);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(failCount, 1, "Swarm Resume must NOT re-dispatch provider-paused member without Retry");

    // 3. URL query string (?view=1) must NOT defeat ping-pong dampening
    const sPing = engine.createSwarm({
      title: "URL Ping-Pong",
      cwd: homeDir,
      max_rounds: 8,
      members: [
        { name: "a", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "b", provider: "mock", model: "mock-sim-1", role: "breaker" },
      ],
      initial_brief: "@a start ping-pong check",
    });
    await engine.waitForUpdate(sPing.id, { sinceSeq: 1, timeoutMs: 4000, waitForIdle: true });
    const pingState = engine.getSnapshot(sPing.id).state;
    const totalTurns = pingState.members.a.board_turns + pingState.members.b.board_turns;
    assert.ok(totalTurns <= 5, `URL ?view=1 must still be dampened before hitting 8-round cap (got ${totalTurns})`);

    // 4. Delta wait returns ultra-lean payload (<1200 bytes on idle)
    const deltaRes = await executeToolCall(engine, "xswarm_wait", {
      swarm_id: sComp.id,
      since_seq: 3,
      timeout_ms: 150,
      detail: "delta",
    });
    const deltaBytes = Buffer.byteLength(JSON.stringify(deltaRes), "utf8");
    assert.ok(deltaBytes < 1200, `Expected lean delta payload <1200B, got ${deltaBytes}B`);
    assert.equal(deltaRes.status, "completed");
    assert.equal(deltaRes.cursor, 3);
    assert.equal(deltaRes.has_more, false);
    assert.equal(deltaRes.graph, undefined);

    engine.shutdown();
  });

  it("P2: LSP framing anchors Content-Length header and rejects oversized lengths", async () => {
    const { PassThrough } = await import("node:stream");
    const { createMcpServer } = await import("../src/mcp_server.mjs");
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const mcp = createMcpServer(engine, { input, output });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" });
    input.write(
      `X-Not-Content-Length: 999\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    await new Promise((r) => setTimeout(r, 60));
    const joined = chunks.join("");
    assert.ok(joined.includes('"id":99'), "Anchored Content-Length must ignore X-Not-Content-Length");

    // Oversized Content-Length must emit JSON-RPC error instead of buffering 16 MB
    input.write("Content-Length: 999999999\r\n\r\n");
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(chunks.join("").includes("-32600"), "Oversized Content-Length must return -32600 error");
    mcp.close();
    input.end();
    engine.shutdown();
  });
});

describe("Cross-Swarm v3.0 Multi-Peer Efficiency & Guardrails", () => {
  it("strips self-mentions on appendMessage while preserving peer mentions", () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({ homeDir });
    const swarm = engine.createSwarm({
      title: "Self Mention Strip",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "fable-design-art", provider: "mock", model: "mock-sim-1", role: "reviewer" },
        { name: "sol-web-mobile", provider: "mock", model: "mock-sim-1", role: "builder" },
      ],
    });
    const msg = engine.postMessage(swarm.id, {
      agent: "fable-design-art",
      text: "**Round 1 — @fable-design-art** checking @sol-web-mobile",
      wake: false,
    });
    assert.deepEqual(msg.mentions, ["sol-web-mobile"]);
    engine.shutdown();
  });

  it("counts Codex completed tool steps accurately in createStreamParser", () => {
    const parser = createStreamParser("codex");
    parser.push(JSON.stringify({ type: "thread.started", thread_id: "t-codex-steps" }));
    for (let i = 1; i <= 5; i++) {
      parser.push(JSON.stringify({ type: "item.started", item: { type: "command_execution", id: `c${i}`, command: `cmd ${i}` } }));
      parser.push(JSON.stringify({ type: "item.completed", item: { type: "command_execution", id: `c${i}`, command: `cmd ${i}` } }));
    }
    parser.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }));
    parser.push(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } }));
    const res = parser.result();
    assert.equal(res.turns, 5, "Codex stream parser must count distinct completed tool steps");
  });

  it("handles standalone [noop] skip silently without posting clutter or burning a board round", async () => {
    const homeDir = makeTempDir();
    let callCount = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async () => {
        callCount++;
        return {
          ok: true,
          rc: 0,
          sessionId: "s-noop",
          text: "[noop]: already answered in prior turn",
          tokens: { input: 40, cache_read: 20, output: 6 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });
    const swarm = engine.createSwarm({
      title: "Silent Noop Skip",
      cwd: homeDir,
      members: [{ name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" }],
      initial_brief: "@sol check if anything else is needed",
    });
    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 0, timeoutMs: 3000, waitForIdle: true });
    assert.equal(callCount, 1);
    assert.equal(settled.messages.length, 1, "[noop] must NOT post a redundant message to the board");
    assert.equal(settled.state.members.sol.board_turns, 0, "[noop] must NOT burn a board round");
    assert.equal(settled.state.members.sol.last_read_seq, 1, "[noop] must still advance cursor");
    assert.ok(settled.events.some((e) => e.type === "turn_skipped"), "Must record turn_skipped event");
    engine.shutdown();
  });

  it("debounces synthesizer wake after Round 1 while peers are active and flushes immediately once idle", async () => {
    const homeDir = makeTempDir();
    const synthPrompts = [];
    let synthTurns = 0;
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        const isSynth = /You are @?neon-synth|"self":\["neon-synth"/i.test(prompt);
        const isSolA = /You are @?sol-a|"self":\["sol-a"/i.test(prompt);
        const isSolB = /You are @?sol-b|"self":\["sol-b"/i.test(prompt);
        if (isSynth) {
          synthTurns++;
          synthPrompts.push(prompt);
          if (synthTurns === 1) {
            return { ok: true, rc: 0, sessionId: "ns-1", text: "Round 1 synth ready.", tokens: { input: 20, cache_read: 0, output: 10 }, turns: 1, wallMs: 5, error: "" };
          }
          return { ok: true, rc: 0, sessionId: "ns-1", text: "Batched final synthesis.\n[done]", tokens: { input: 20, cache_read: 0, output: 10 }, turns: 1, wallMs: 5, error: "" };
        }
        if (isSolA) {
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true, rc: 0, sessionId: "sa-1", text: "SOL_A_FINDING for @neon-synth", tokens: { input: 20, cache_read: 0, output: 10 }, turns: 1, wallMs: 20, error: "" };
        }
        if (isSolB) {
          await new Promise((r) => setTimeout(r, 90));
          return { ok: true, rc: 0, sessionId: "sb-1", text: "SOL_B_FINDING for @neon-synth", tokens: { input: 20, cache_read: 0, output: 10 }, turns: 1, wallMs: 90, error: "" };
        }
        return { ok: true, rc: 0, sessionId: "x", text: "ok", tokens: { input: 10, cache_read: 0, output: 5 }, turns: 1, wallMs: 5, error: "" };
      },
    });

    const swarm = engine.createSwarm({
      title: "Synthesizer Quorum Debounce",
      cwd: homeDir,
      max_concurrent: 3,
      synthesizer_debounce_ms: 400,
      members: [
        { name: "sol-a", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "sol-b", provider: "mock", model: "mock-sim-1", role: "breaker" },
        { name: "neon-synth", provider: "mock", model: "mock-sim-1", role: "synthesizer" },
      ],
      initial_brief: "@sol-a @sol-b @neon-synth start audit",
    });

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 4000, waitForIdle: true });
    assert.equal(settled.state.status, "completed");
    assert.equal(synthTurns, 2, "Synthesizer must batch both peer replies into 1 post-Round-1 synthesis turn");
    assert.ok(synthPrompts[1].includes("SOL_A_FINDING") && synthPrompts[1].includes("SOL_B_FINDING"), "Batched synthesis turn must see BOTH peers' findings together");
    engine.shutdown();
  });

  it("auto-pauses swarm when optional budget_tokens guardrail is reached", async () => {
    const homeDir = makeTempDir();
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async () => ({
        ok: true,
        rc: 0,
        sessionId: "s-bud",
        text: "@fable passing work along",
        tokens: { input: 1000, cache_read: 400, output: 200 }, // 600 non-cached + 200 output = 800 billable
        turns: 1,
        wallMs: 5,
        error: "",
      }),
    });

    const swarm = engine.createSwarm({
      title: "Budget Guardrail",
      cwd: homeDir,
      budget_tokens: 500,
      members: [
        { name: "sol", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "fable", provider: "mock", model: "mock-sim-1", role: "reviewer" },
      ],
      initial_brief: "@sol start",
    });

    const settled = await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 3000, waitForIdle: true });
    assert.equal(settled.state.paused, true, "Swarm must auto-pause once billable tokens exceed budget_tokens");
    assert.equal(settled.state.status, "paused");
    assert.equal(settled.state.members.fable.board_turns, 0, "Fable must not dispatch after budget exceeded");
    assert.ok(settled.events.some((e) => e.type === "budget_exceeded"));
    engine.shutdown();
  });
});

describe("Cross-Swarm v3.1 Stress-Test Bug Fixes (Delta Poll, Orphan Recovery, Mention & Question Hygiene)", () => {
  it("supports xswarm_wait detail='delta' + cursor pagination + provider_alerts over HTTP daemon proxy and local paths", async () => {
    const { MCP_TOOLS } = await import("../src/mcp_server.mjs");
    const waitTool = MCP_TOOLS.find((t) => t.name === "xswarm_wait");
    assert.ok(waitTool, "xswarm_wait schema must exist");
    assert.deepEqual(waitTool.inputSchema.properties.detail.enum, ["delta", "compact", "full"]);

    const homeDir = makeTempDir();
    const daemonEngine = new SwarmEngine({ homeDir });
    const swarm = daemonEngine.createSwarm({
      title: "Delta Proxy Poll",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "sol-a", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "fable-b", provider: "mock", model: "mock-sim-1", role: "reviewer" },
      ],
    });
    daemonEngine.postMessage(swarm.id, { agent: "coordinator", text: "Post 1", wake: false });
    daemonEngine.postMessage(swarm.id, { agent: "sol-a", text: "Post 2", wake: false });
    daemonEngine.postMessage(swarm.id, { agent: "fable-b", text: "Post 3", wake: false });
    daemonEngine._recordProviderAlert(swarm.id, {
      severity: "critical",
      kind: "quota_exhausted",
      provider: "codex",
      member: "sol-a",
      message: "Codex quota hit",
    });

    const started = await startServer(daemonEngine, {
      port: 0,
      host: "127.0.0.1",
      registerDaemon: true,
    });
    const proxyClientEngine = new SwarmEngine({ homeDir, reconcileOrphans: false });

    try {
      // 1. Proxied delta poll with limit=1 paginates cleanly via cursor without state/graph/events bloat
      const page1 = await executeToolCall(
        proxyClientEngine,
        "xswarm_wait",
        { swarm_id: swarm.id, since_seq: 1, limit: 1, timeout_ms: 500, detail: "delta" },
        { useDaemonProxy: true },
      );
      assert.equal(page1.timedOut, false);
      assert.equal(page1.head, 3);
      assert.equal(page1.cursor, 2);
      assert.equal(page1.has_more, true);
      assert.equal(page1.messages.length, 1);
      assert.equal(page1.messages[0].seq, 2);
      assert.equal(page1.state, undefined, "delta response must omit full state");
      assert.equal(page1.graph, undefined, "delta response must omit graph");
      assert.equal(page1.events, undefined, "delta response must omit events");
      assert.equal(page1.provider_alerts.length, 1);
      assert.equal(page1.active_members.length, 2);

      // 2. Follow-up poll using previous cursor as since_seq fetches #3 and settles has_more=false
      const page2 = await executeToolCall(
        proxyClientEngine,
        "xswarm_wait",
        { swarm_id: swarm.id, since_seq: page1.cursor, limit: 10, timeout_ms: 500, detail: "delta" },
        { useDaemonProxy: true },
      );
      assert.equal(page2.head, 3);
      assert.equal(page2.cursor, 3);
      assert.equal(page2.has_more, false);
      assert.deepEqual(page2.messages.map((m) => m.seq), [3]);

      // 3. Idle timeout delta poll over HTTP proxy returns cleanly (no fetch failed) with compact payload
      const idlePoll = await executeToolCall(
        proxyClientEngine,
        "xswarm_wait",
        { swarm_id: swarm.id, since_seq: page2.cursor, timeout_ms: 180, detail: "delta" },
        { useDaemonProxy: true },
      );
      assert.equal(idlePoll.timedOut, true);
      assert.equal(idlePoll.reason, "timeout");
      assert.equal(idlePoll.head, 3);
      assert.equal(idlePoll.cursor, 3);
      assert.equal(idlePoll.messages.length, 0);
      assert.equal(idlePoll.provider_alerts.length, 1);
      assert.ok(Buffer.byteLength(JSON.stringify(idlePoll), "utf8") < 1600);

      // 4. Backward-compatible compact=true / compact=false still expose cursor + head + provider_alerts
      const compactRes = await executeToolCall(
        proxyClientEngine,
        "xswarm_wait",
        { swarm_id: swarm.id, since_seq: 2, timeout_ms: 300, compact: true },
        { useDaemonProxy: true },
      );
      assert.equal(compactRes.cursor, 3);
      assert.equal(compactRes.head, 3);
      assert.ok(compactRes.state);
      assert.equal(compactRes.provider_alerts.length, 1);

      const fullRes = await executeToolCall(
        proxyClientEngine,
        "xswarm_wait",
        { swarm_id: swarm.id, since_seq: 2, timeout_ms: 300, compact: false },
        { useDaemonProxy: true },
      );
      assert.equal(fullRes.cursor, 3);
      assert.equal(fullRes.head, 3);
      assert.ok(fullRes.state);
      assert.equal(fullRes.provider_alerts.length, 1);
    } finally {
      started.server.closeAllConnections?.();
      await new Promise((r) => started.server.close(r));
      daemonEngine.shutdown();
    }
  });

  it("recovers orphaned working workers on daemon restart, hydration, and graceful shutdown without clobbering a live daemon", async () => {
    const homeDir = makeTempDir();
    const initialEngine = new SwarmEngine({ homeDir });
    const swarm = initialEngine.createSwarm({
      title: "Orphan Recovery Test",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "sol-worker", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "fable-worker", provider: "mock", model: "mock-sim-1", role: "reviewer" },
      ],
    });
    initialEngine.postMessage(swarm.id, { agent: "coordinator", text: "Initial brief", wake: false });

    // Simulate a hard crash: persist sol-worker stuck in status="working" with no active process
    const crashedState = initialEngine.store.loadMembers(swarm.id);
    crashedState.status = "running";
    crashedState.members["sol-worker"].status = "working";
    crashedState.members["sol-worker"].activity = "Running tests before crash...";
    initialEngine.store.saveMembers(swarm.id, crashedState);
    initialEngine.shutdown();

    // 1. New daemon starting up immediately reconciles orphaned workers to waiting + idle
    const restartedDaemon = new SwarmEngine({ homeDir, reconcileOrphans: false });
    const started = await startServer(restartedDaemon, {
      port: 0,
      host: "127.0.0.1",
      registerDaemon: true,
    });

    try {
      const recoveredSnap = restartedDaemon.getSnapshot(swarm.id);
      assert.equal(recoveredSnap.state.members["sol-worker"].status, "waiting");
      assert.equal(recoveredSnap.state.members["sol-worker"].activity, "");
      assert.equal(recoveredSnap.state.members["sol-worker"].interrupted_reason, "daemon_restart");
      assert.equal(recoveredSnap.state.status, "idle");
      assert.ok(recoveredSnap.events.some((e) => e.type === "worker_recovered"));

      // wait_for_idle resolves immediately instead of freezing forever
      const waited = await restartedDaemon.waitForUpdate(swarm.id, {
        sinceSeq: 1,
        timeoutMs: 500,
        waitForIdle: true,
      });
      assert.equal(waited.timedOut, false);
      assert.equal(waited.reason, "idle");

      // 2. While the live daemon is running, a passive/external SwarmEngine must NOT clobber
      //    a live working worker on disk
      const liveState = restartedDaemon.store.loadMembers(swarm.id);
      liveState.status = "running";
      liveState.members["fable-worker"].status = "working";
      restartedDaemon.store.saveMembers(swarm.id, liveState);

      const bystanderEngine = new SwarmEngine({ homeDir });
      const bystanderSnap = bystanderEngine.store.loadMembers(swarm.id);
      assert.equal(
        bystanderSnap.members["fable-worker"].status,
        "working",
        "Bystander engine must not clobber working workers while a live daemon owns homeDir",
      );
      bystanderEngine.shutdown();
    } finally {
      started.server.closeAllConnections?.();
      await new Promise((r) => started.server.close(r));
      restartedDaemon.shutdown();
    }

    // 3. After daemon exits (daemon.json removed), hydration on a standalone engine recovers fable-worker
    const standaloneEngine = new SwarmEngine({ homeDir, reconcileOrphans: false });
    standaloneEngine._reconcileOrphans = true;
    const hydrated = standaloneEngine.getDeltaSnapshot(swarm.id);
    assert.equal(hydrated.status, "idle");
    const fableEntry = hydrated.active_members.find((m) => m.name === "fable-worker");
    assert.equal(fableEntry.status, "waiting");
    standaloneEngine.shutdown();

    // 4. Graceful shutdown synchronously clears in-flight working state on disk
    let releaseTurn;
    const turnGate = new Promise((r) => { releaseTurn = r; });
    const liveTurnEngine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ signal }) => {
        await Promise.race([
          turnGate,
          new Promise((r) => signal.addEventListener("abort", r, { once: true })),
        ]);
        return { ok: false, rc: -1, text: "", error: "aborted", turns: 1, wallMs: 5, tokens: {} };
      },
    });
    liveTurnEngine.postMessage(swarm.id, { agent: "coordinator", text: "@sol-worker run long task" });
    // Wait briefly until sol-worker enters working state
    for (let i = 0; i < 30; i++) {
      if (liveTurnEngine.store.loadMembers(swarm.id).members["sol-worker"].status === "working") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(liveTurnEngine.store.loadMembers(swarm.id).members["sol-worker"].status, "working");
    liveTurnEngine.shutdown();
    releaseTurn();
    const afterShutdown = liveTurnEngine.store.loadMembers(swarm.id);
    assert.equal(afterShutdown.members["sol-worker"].status, "waiting");
    assert.equal(afterShutdown.members["sol-worker"].interrupted_reason, "engine_shutdown");
    assert.equal(afterShutdown.status, "idle");
  });

  it("enforces clean HTTP client timeout headroom in daemonFetch without opaque fetch failed errors", async () => {
    const { daemonFetch } = await import("../src/daemon_client.mjs");
    let timer;
    const slowServer = http.createServer((_req, res) => {
      timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 600);
    });
    await new Promise((r) => slowServer.listen(0, "127.0.0.1", r));
    const port = slowServer.address().port;

    try {
      await assert.rejects(
        () => daemonFetch({ url: `http://127.0.0.1:${port}`, token: "tok" }, "GET", "/slow", null, 120),
        (err) => err.code === "ETIMEDOUT" && /timed out/i.test(err.message),
      );
      const ok = await daemonFetch({ url: `http://127.0.0.1:${port}`, token: "tok" }, "GET", "/slow", null, 1500);
      assert.deepEqual(ok, { ok: true });
    } finally {
      clearTimeout(timer);
      slowServer.closeAllConnections?.();
      await new Promise((r) => slowServer.close(r));
    }
  });

  it("preserves single-backtick @peer mentions, strips self-mentions, and attributes multi-peer open_questions per peer", async () => {
    const { computeGraph } = await import("../src/board.mjs");
    const homeDir = makeTempDir();
    const woken = [];
    const engine = new SwarmEngine({
      homeDir,
      runProviderTurn: async ({ prompt }) => {
        const match = /"self":\["([\w-]+)"|You are ([\w-]+)|you are @([\w-]+)/i.exec(prompt);
        const who = match?.[1] || match?.[2] || match?.[3] || "unknown";
        woken.push(who);
        return {
          ok: true,
          rc: 0,
          sessionId: `s-${who}`,
          text: `[checkpoint] Checked my slice.`,
          tokens: { input: 20, cache_read: 0, output: 10 },
          turns: 1,
          wallMs: 5,
          error: "",
        };
      },
    });

    const swarm = engine.createSwarm({
      title: "Mention & Question Hygiene",
      cwd: homeDir,
      auto_start: false,
      members: [
        { name: "fable-fun-ux", provider: "mock", model: "mock-sim-1", role: "reviewer" },
        { name: "sol-code-tests", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "neon-synth", provider: "mock", model: "mock-sim-1", role: "synthesizer" },
      ],
    });

    // 0. Pure self-mention (plain & backticked) must never add self to mentions or wake author
    const msgSelfOnly = engine.postMessage(swarm.id, {
      agent: "fable-fun-ux",
      text: "**Round 1 · @fable-fun-ux** checking (`@fable-fun-ux`) solo notes.",
    });
    assert.deepEqual(msgSelfOnly.mentions, []);
    await engine.waitForUpdate(swarm.id, { sinceSeq: 1, timeoutMs: 200, waitForIdle: true });
    assert.deepEqual(woken, [], "Self-only mention must wake zero workers");

    // 1. Single-backtick @peer wakes recipient & builds graph edge, while self-mention (plain & backticked) is dropped
    const msg1 = engine.postMessage(swarm.id, {
      agent: "fable-fun-ux",
      text: [
        "**Round 2 · @fable-fun-ux** (also `@fable-fun-ux` header)",
        "- `@sol-code-tests`: Can you add a regression test for the replay race?",
        "- `@neon-synth`: Should we keep delta payloads under 1 KB?",
        "```js",
        "// @sol-code-tests inside fenced block should be ignored",
        "```",
      ].join("\n"),
    });

    assert.deepEqual(
      msg1.mentions,
      ["sol-code-tests", "neon-synth"],
      "Backticked peer handles must be extracted while self-mentions are stripped",
    );

    await engine.waitForUpdate(swarm.id, { sinceSeq: msg1.seq, timeoutMs: 3000, waitForIdle: true });
    assert.ok(woken.includes("sol-code-tests"), "Backticked @sol-code-tests must wake the worker");
    assert.ok(woken.includes("neon-synth"), "Backticked @neon-synth must wake the worker");
    assert.ok(!woken.includes("fable-fun-ux"), "Self-mention must never wake the author");

    // Verify graph edges include backticked mentions and exclude self-edges
    const snap1 = engine.getSnapshot(swarm.id);
    const graph = computeGraph(snap1.state, [msg1]);
    assert.ok(graph.edges.some((e) => e.from === "fable-fun-ux" && e.to === "sol-code-tests" && e.direct === 1));
    assert.ok(graph.edges.some((e) => e.from === "fable-fun-ux" && e.to === "neon-synth" && e.direct === 1));
    assert.ok(!graph.edges.some((e) => e.from === "fable-fun-ux" && e.to === "fable-fun-ux"));

    // Verify multi-peer open_questions attribution (each peer gets ONLY its own question)
    const qSol = snap1.state.open_questions.find((q) => q.seq === msg1.seq && q.to === "sol-code-tests");
    const qNeon = snap1.state.open_questions.find((q) => q.seq === msg1.seq && q.to === "neon-synth");
    const qSelf = snap1.state.open_questions.find((q) => q.seq === msg1.seq && q.to === "fable-fun-ux");
    assert.ok(qSol, "sol-code-tests must have an open_question");
    assert.ok(qNeon, "neon-synth must have an open_question");
    assert.equal(qSelf, undefined, "Self must never receive an open_question");
    assert.ok(qSol.snippet.includes("replay race"), `sol snippet should contain its own question: ${qSol.snippet}`);
    assert.ok(!qSol.snippet.includes("delta payloads"), `sol snippet must NOT contain neon's question: ${qSol.snippet}`);
    assert.ok(qNeon.snippet.includes("delta payloads"), `neon snippet should contain its own question: ${qNeon.snippet}`);
    assert.ok(!qNeon.snippet.includes("replay race"), `neon snippet must NOT contain sol's question: ${qNeon.snippet}`);

    // 2. Same-line separate questions + non-question mention of another peer
    const msg2 = engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "@sol-code-tests Is the timeout clamped to 120s? @neon-synth Can we ship v3.1 today?",
      wake: false,
    });
    const snap2 = engine.getSnapshot(swarm.id);
    const q2Sol = snap2.state.open_questions.find((q) => q.seq === msg2.seq && q.to === "sol-code-tests");
    const q2Neon = snap2.state.open_questions.find((q) => q.seq === msg2.seq && q.to === "neon-synth");
    assert.ok(q2Sol.snippet.includes("timeout clamped") && !q2Sol.snippet.includes("ship v3.1"));
    assert.ok(q2Neon.snippet.includes("ship v3.1") && !q2Neon.snippet.includes("timeout clamped"));

    // 3. Statement mentioning @peerA followed by question solely to @peerB must NOT assign question to @peerA
    const msg3 = engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "Agreed with @sol-code-tests on #1. @fable-fun-ux Does the sidebar wrap at 1280px?",
      wake: false,
    });
    const snap3 = engine.getSnapshot(swarm.id);
    const q3Sol = snap3.state.open_questions.find((q) => q.seq === msg3.seq && q.to === "sol-code-tests");
    const q3Fable = snap3.state.open_questions.find((q) => q.seq === msg3.seq && q.to === "fable-fun-ux");
    assert.equal(q3Sol, undefined, "Non-question mention of sol-code-tests must not create an open_question");
    assert.ok(q3Fable && q3Fable.snippet.includes("sidebar wrap"));

    // 4. Shared question addressing two peers assigns that shared question to both
    const msg4 = engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "@sol-code-tests @fable-fun-ux Can both of you confirm the lock invariant?",
      wake: false,
    });
    const snap4 = engine.getSnapshot(swarm.id);
    const q4Sol = snap4.state.open_questions.find((q) => q.seq === msg4.seq && q.to === "sol-code-tests");
    const q4Fable = snap4.state.open_questions.find((q) => q.seq === msg4.seq && q.to === "fable-fun-ux");
    assert.ok(q4Sol && q4Sol.snippet.includes("lock invariant"));
    assert.ok(q4Fable && q4Fable.snippet.includes("lock invariant"));

    engine.shutdown();
  });
});
