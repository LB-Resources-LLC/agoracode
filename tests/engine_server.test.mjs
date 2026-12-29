import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/cli.mjs";
import { MCP_TOOLS, createMcpServer } from "../src/mcp_server.mjs";
import { PATTERNS, listPatterns, recommendPattern } from "../src/planner.mjs";
import { startServer } from "../src/server.mjs";
import { SwarmEngine } from "../src/swarm_engine.mjs";

delete process.env.CROSS_SWARM_DEPTH;

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const tempDirs = [];
const enginesToClose = [];
const serversToClose = [];

function makeTempDir(prefix = "xswarm-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEngine(options = {}) {
  const homeDir = options.homeDir || makeTempDir("xswarm-home-");
  const engine = new SwarmEngine({ homeDir, ...options });
  enginesToClose.push(engine);
  return { engine, homeDir };
}

afterEach(async () => {
  while (enginesToClose.length) {
    const eng = enginesToClose.pop();
    eng.shutdown();
  }
  while (serversToClose.length) {
    const srv = serversToClose.pop();
    srv.closeAllStreams?.();
    await new Promise((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release
    }
  }
});

describe("planner", () => {
  it("exposes all 5 patterns via PATTERNS and listPatterns()", () => {
    const expected = [
      "focused",
      "maker_breaker",
      "review_panel",
      "full_swarm",
      "custom",
    ];
    assert.deepEqual(Object.keys(PATTERNS), expected);
    const list = listPatterns();
    assert.equal(list.length, expected.length);
    for (const p of list) {
      assert.ok(p.name && p.description && p.recommendedFor);
      assert.ok(Array.isArray(p.members) && p.members.length >= 1);
      for (const m of p.members) {
        assert.ok(m.name && m.provider && m.model && m.role && m.mode);
      }
      if (p.id !== "focused") {
        const providers = new Set(p.members.map((m) => m.provider));
        assert.deepEqual(
          [...providers].sort(),
          ["agy", "claude", "codex"],
          `Multi-agent preset "${p.id}" must include all 3 model families (OpenAI, Google, Anthropic)`,
        );
        assert.equal(
          p.members.some((m) => /fable/i.test(m.model)),
          false,
          `Default preset "${p.id}" should use cost-effective Sonnet instead of premium Fable by default`,
        );
      }
    }
  });

  it("recommends the right pattern from task descriptions", () => {
    const review = recommendPattern(
      "Conduct a read-only security audit and code review of the API gateway",
    );
    assert.equal(review.pattern, "review_panel");
    assert.ok(review.members.every((m) => m.mode === "read"));

    const mb = recommendPattern(
      "Harden the signed escrow state machine against replay bugs and balance exploits",
    );
    assert.equal(mb.pattern, "maker_breaker");
    assert.ok(mb.members.some((m) => m.role === "maker"));
    assert.ok(mb.members.some((m) => m.role === "breaker"));

    const full = recommendPattern(
      "Build a multi-module full-stack analytics daemon with frontend and backend",
    );
    assert.equal(full.pattern, "full_swarm");
    assert.ok(full.members.some((m) => m.isolation === "worktree"));

    const focused = recommendPattern("Add a --version flag to the CLI script");
    assert.equal(focused.pattern, "focused");
    assert.equal(focused.members.length, 1);
  });

  it("supports useMock option to route every recommended worker to mock", () => {
    const rec = recommendPattern("Harden billing state machine", {
      useMock: true,
    });
    assert.equal(rec.pattern, "maker_breaker");
    assert.ok(rec.members.every((m) => m.provider === "mock"));
    assert.ok(rec.members.every((m) => m.model === "mock-sim-1"));
  });
});

describe("SwarmEngine", () => {
  it("runs seedDemoSwarm() end-to-end with real mock provider, P2P @mentions, streaming activity, session resume & [pass_clean] stop", async () => {
    const { engine } = makeEngine();
    const seenTypes = new Set();
    const activities = [];
    engine.on("update", (ev) => {
      seenTypes.add(ev.type);
      if (ev.type === "activity") activities.push(ev.payload);
    });

    const swarm = engine.seedDemoSwarm();
    assert.equal(swarm.pattern, "maker_breaker");
    assert.ok(swarm.members["sol-maker"]);
    assert.ok(swarm.members["fable-breaker"]);
    assert.ok(swarm.members["neon-verifier"]);

    const done = await engine.waitForUpdate(swarm.id, {
      sinceSeq: 1,
      timeoutMs: 15_000,
      waitForIdle: true,
    });
    assert.equal(done.timedOut, false);
    assert.equal(done.state.status, "completed");

    // Expect coordinator kickoff + 2 maker turns + 2 breaker turns = 5 posts
    assert.ok(
      done.messages.length >= 5,
      `expected >= 5 posts, got ${done.messages.length}`,
    );
    const lastMsg = done.messages.at(-1);
    assert.ok(
      lastMsg.tags.includes("pass_clean") || lastMsg.tags.includes("done"),
    );

    const maker = done.state.members["sol-maker"];
    const breaker = done.state.members["fable-breaker"];
    assert.equal(maker.turns, 2);
    assert.equal(breaker.turns, 2);
    assert.ok(maker.session_id && maker.session_id.startsWith("mock:"));
    assert.ok(breaker.session_id && breaker.session_id.startsWith("mock:"));
    assert.ok(maker.tokens.input > 0 && maker.tokens.output > 0);
    assert.ok(maker.tokens.cache_read > 0, "round 2 should record cache_read");
    assert.ok(maker.wall_ms > 0);
    assert.ok(maker.activity_log.length > 0 && maker.activity_log.length <= 20);
    assert.ok(activities.length >= 4);
    assert.ok(seenTypes.has("message"));
    assert.ok(seenTypes.has("activity"));
    assert.ok(seenTypes.has("member"));
    assert.ok(seenTypes.has("status"));

    // Verify graph captured direct P2P edges between sol-maker and fable-breaker
    assert.ok(
      done.graph.edges.some(
        (e) => e.from === "sol-maker" && e.to === "fable-breaker",
      ),
    );
    assert.ok(
      done.graph.edges.some(
        (e) => e.from === "fable-breaker" && e.to === "sol-maker",
      ),
    );
  });

  it("enforces max_concurrent, pause/resume AbortSignal cancellation, stop/kill/switch_model, and max_rounds", async () => {
    let runningNow = 0;
    let peakConcurrent = 0;
    let abortCount = 0;

    const stubRunner = async ({ prompt, signal, onActivity, sessionId }) => {
      runningNow++;
      peakConcurrent = Math.max(peakConcurrent, runningNow);
      onActivity({ kind: "tool", summary: "Running stub step" });
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 120);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              abortCount++;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        const isFirst = /You are w1\b/.test(prompt);
        return {
          ok: true,
          rc: 0,
          sessionId: sessionId || "stub-sess-1",
          text: isFirst ? "@w2 handing off [checkpoint]" : "w2 ack [checkpoint]",
          tokens: { input: 100, cache_read: 20, output: 30 },
          turns: 1,
          wallMs: 120,
          error: "",
        };
      } finally {
        runningNow--;
      }
    };

    const { engine } = makeEngine({ runProviderTurn: stubRunner });
    const swarm = engine.createSwarm({
      title: "Concurrency & Control Test",
      pattern: "custom",
      auto_start: false,
      max_concurrent: 1,
      max_rounds: 3,
      members: [
        { name: "w1", provider: "mock", model: "mock-sim-1", role: "builder" },
        { name: "w2", provider: "mock", model: "mock-sim-1", role: "reviewer" },
        { name: "w3", provider: "mock", model: "mock-sim-1", role: "reviewer" },
      ],
    });

    // Wake all 3 simultaneously via @all -> max_concurrent=1 must serialize them
    engine.postMessage(swarm.id, {
      agent: "coordinator",
      text: "@all please inspect this",
    });

    // Pause mid-flight -> should abort active runner
    await new Promise((r) => setTimeout(r, 40));
    const pausedState = engine.pauseSwarm(swarm.id);
    assert.equal(pausedState.paused, true);
    assert.equal(pausedState.status, "paused");
    assert.ok(abortCount >= 1, "pauseSwarm must abort active AbortSignal");

    // Switch model on w1 -> updates provider/model/effort and clears session_id
    const switched = engine.switchModel(swarm.id, "w1", {
      provider: "claude",
      model: "claude-fable-5-2",
      effort: "xhigh",
    });
    assert.equal(switched.provider, "claude");
    assert.equal(switched.model, "claude-fable-5-2");
    assert.equal(switched.effort, "xhigh");
    assert.equal(switched.session_id, null);

    // Kill w3 -> marked killed
    const killed = engine.killMember(swarm.id, "w3");
    assert.equal(killed.killed, true);
    assert.equal(killed.status, "killed");

    // Cannot kill coordinator or switch model on killed member
    assert.throws(() => engine.killMember(swarm.id, "coordinator"));
    assert.throws(() =>
      engine.switchModel(swarm.id, "w3", { provider: "mock", model: "mock-sim-1" }),
    );

    // Resume swarm -> w1 and w2 finish unread @all without exceeding max_concurrent=1 or max_rounds=3
    engine.resumeSwarm(swarm.id);
    const settled = await engine.waitForUpdate(swarm.id, {
      sinceSeq: 1,
      timeoutMs: 5000,
      waitForIdle: true,
    });
    assert.equal(settled.timedOut, false);
    assert.equal(peakConcurrent, 1);
    const totalTurns =
      settled.state.members.w1.turns +
      settled.state.members.w2.turns +
      settled.state.members.w3.turns;
    assert.ok(totalTurns <= 3, `max_rounds=3 exceeded: ${totalTurns}`);
    assert.equal(settled.state.members.w3.turns, 0, "killed member must not wake");
  });
});

describe("HTTP API & SSE server", () => {
  it("serves static UI safely, enforces loopback binding, handles all API endpoints & streams live SSE", async () => {
    const uiDir = makeTempDir("xswarm-ui-");
    fs.writeFileSync(
      path.join(uiDir, "index.html"),
      "<!doctype html><h1>Cross-Swarm UI</h1>",
      "utf8",
    );
    fs.writeFileSync(path.join(uiDir, "styles.css"), "body{color:#fff}", "utf8");

    const { engine } = makeEngine();

    // Non-loopback host must be rejected
    assert.throws(() => startServer(engine, { host: "0.0.0.0", port: 0, uiDir }));

    const started = await startServer(engine, {
      host: "127.0.0.1",
      port: 0,
      uiDir,
    });
    serversToClose.push(started.server);
    const base = started.url;

    // 1. Static serving + headers + traversal protection
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type"), /text\/html/);
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    assert.match(await htmlRes.text(), /Cross-Swarm UI/);

    const cssRes = await fetch(`${base}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type"), /text\/css/);

    const traversalRes = await fetch(`${base}/..%2fpackage.json`);
    assert.equal(traversalRes.status, 403);

    // 2. GET /api/meta
    const metaRes = await fetch(`${base}/api/meta`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.ok(meta.providers && meta.providers.mock?.available);
    assert.ok(Array.isArray(meta.catalog) && meta.catalog.length > 0);
    assert.ok(Array.isArray(meta.patterns) && meta.patterns.length === 5);

    // 3. POST /api/swarms (paused/manual auto_start=false so we control events deterministically)
    const createRes = await fetch(`${base}/api/swarms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({
        title: "HTTP Test Swarm",
        pattern: "focused",
        useMock: true,
        auto_start: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const { swarm } = await createRes.json();
    assert.ok(swarm.id);

    // 4. GET /api/swarms & GET /api/swarms/:id
    const listRes = await fetch(`${base}/api/swarms`);
    assert.equal(listRes.status, 200);
    const { swarms } = await listRes.json();
    assert.ok(swarms.some((s) => s.id === swarm.id));

    const getRes = await fetch(`${base}/api/swarms/${swarm.id}`);
    assert.equal(getRes.status, 200);
    const snap = await getRes.json();
    assert.equal(snap.state.title, "HTTP Test Swarm");

    // 5. Connect SSE client before posting message & control updates
    const sseEvents = [];
    const sseReq = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/api/swarms/${swarm.id}/stream`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"], /text\/event-stream/);
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          const frames = buf.split("\n\n");
          buf = frames.pop();
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(":")) continue;
            const eventLine = frame
              .split("\n")
              .find((l) => l.startsWith("event: "));
            const dataLine = frame
              .split("\n")
              .find((l) => l.startsWith("data: "));
            if (eventLine && dataLine) {
              sseEvents.push({
                event: eventLine.slice(7).trim(),
                data: JSON.parse(dataLine.slice(6)),
              });
            }
          }
        });
        resolve({ req, res });
      });
      req.on("error", reject);
    });

    // Wait briefly for initial snapshot event
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      sseEvents.some((e) => e.event === "snapshot"),
      "SSE must emit initial snapshot event",
    );

    // 6. Add member, rename title, pause, resume, switch_model, kill, post message, read raw
    const addRes = await fetch(`${base}/api/swarms/${swarm.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({
        name: "fable-extra",
        provider: "mock",
        model: "mock-sim-1",
        role: "reviewer",
        mode: "read",
      }),
    });
    assert.equal(addRes.status, 201);

    const renameRes = await fetch(`${base}/api/swarms/${swarm.id}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({ action: "title", title: "Renamed Swarm" }),
    });
    assert.equal(renameRes.status, 200);
    assert.equal((await renameRes.json()).state.title, "Renamed Swarm");

    const pauseRes = await fetch(`${base}/api/swarms/${swarm.id}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({ action: "pause" }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).state.paused, true);

    const patchRes = await fetch(
      `${base}/api/swarms/${swarm.id}/members/fable-extra`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
        body: JSON.stringify({ action: "kill" }),
      },
    );
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).member.killed, true);

    const postRes = await fetch(`${base}/api/swarms/${swarm.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({ text: "Status check while paused" }),
    });
    assert.equal(postRes.status, 201);

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(sseEvents.some((e) => e.event === "message"));
    assert.ok(sseEvents.some((e) => e.event === "status"));
    assert.ok(sseEvents.some((e) => e.event === "member"));

    // Close SSE cleanly
    sseReq.req.destroy();

    const rawRes = await fetch(`${base}/api/swarms/${swarm.id}/raw`);
    assert.equal(rawRes.status, 200);
    const raw = await rawRes.json();
    assert.equal(raw.members.title, "Renamed Swarm");
    assert.equal(raw.board.length, 1);
    assert.ok(Array.isArray(raw.events) && raw.events.length > 0);

    // 7. POST /api/swarms/demo (requires strict application/json to block empty-body CSRF)
    const demoRes = await fetch(`${base}/api/swarms/demo`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: "{}",
    });
    assert.equal(demoRes.status, 201);
    const { swarm: demoSwarm } = await demoRes.json();
    assert.ok(demoSwarm.id);

    // 8. Error responses (400, 404, 405, 413)
    const badJson = await fetch(`${base}/api/swarms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);

    const notFound = await fetch(`${base}/api/swarms/does-not-exist`);
    assert.equal(notFound.status, 404);

    const badMethod = await fetch(`${base}/api/meta`, { method: "DELETE", headers: { "X-Cross-Swarm-Token": started.token } });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("allow"), "GET");

    const tooBig = await fetch(`${base}/api/swarms`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Cross-Swarm-Token": started.token },
      body: JSON.stringify({ title: "x".repeat(1024 * 1024 + 64) }),
    });
    assert.equal(tooBig.status, 413);
  });
});

describe("MCP stdio server", () => {
  it("handles initialize, tools/list, and tools/call end-to-end over in-process streams", async () => {
    const { engine } = makeEngine();
    const input = new PassThrough();
    const output = new PassThrough();
    const mcp = createMcpServer(engine, { input, output });

    const responses = [];
    let outBuf = "";
    output.setEncoding("utf8");
    output.on("data", (chunk) => {
      outBuf += chunk;
      const lines = outBuf.split("\n");
      outBuf = lines.pop();
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    const rpc = async (msg) => {
      const before = responses.length;
      input.write(`${JSON.stringify(msg)}\n`);
      if (msg.id === undefined) {
        await new Promise((r) => setTimeout(r, 30));
        return null;
      }
      const deadline = Date.now() + 5000;
      while (responses.length <= before && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return responses[responses.length - 1];
    };

    const init = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    assert.equal(init.result.serverInfo.name, "cross-swarm");

    // Notification must not emit a response
    const notifCountBefore = responses.length;
    await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(responses.length, notifCountBefore);

    const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listed.result.tools.length, MCP_TOOLS.length);
    const toolNames = listed.result.tools.map((t) => t.name);
    for (const expected of [
      "xswarm_providers",
      "xswarm_list",
      "xswarm_create",
      "xswarm_post",
      "xswarm_read",
      "xswarm_wait",
      "xswarm_add_member",
      "xswarm_control",
    ]) {
      assert.ok(toolNames.includes(expected), `missing tool ${expected}`);
    }

    const providersCall = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "xswarm_providers",
        arguments: { task: "Harden escrow security", use_mock: true },
      },
    });
    assert.equal(providersCall.result.isError, false);
    const providersPayload = JSON.parse(providersCall.result.content[0].text);
    assert.equal(providersPayload.recommendation.pattern, "maker_breaker");

    const createCall = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "xswarm_create",
        arguments: {
          title: "MCP Swarm",
          pattern: "focused",
          use_mock: true,
          auto_start: false,
        },
      },
    });
    const { swarm } = JSON.parse(createCall.result.content[0].text);
    assert.ok(swarm.id);

    const addCall = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "xswarm_add_member",
        arguments: {
          swarm_id: swarm.id,
          name: "fable-check",
          provider: "mock",
          model: "mock-sim-1",
          role: "breaker",
          mode: "read",
        },
      },
    });
    assert.equal(addCall.result.isError, false);

    const postCall = await rpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "xswarm_post",
        arguments: {
          swarm_id: swarm.id,
          text: "@sol Implement checkpoint logic and ping fable-check",
        },
      },
    });
    assert.equal(postCall.result.isError, false);

    const waitCall = await rpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "xswarm_wait",
        arguments: {
          swarm_id: swarm.id,
          since_seq: 1,
          timeout_ms: 10_000,
          wait_for_idle: true,
        },
      },
    });
    const waitPayload = JSON.parse(waitCall.result.content[0].text);
    assert.equal(waitPayload.timedOut, false);
    assert.ok(waitPayload.head >= 2);

    const readCall = await rpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "xswarm_read",
        arguments: { swarm_id: swarm.id },
      },
    });
    const readPayload = JSON.parse(readCall.result.content[0].text);
    assert.equal(readPayload.state.id, swarm.id);
    assert.ok(readPayload.messages.length >= 2);

    const ctrlCall = await rpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "xswarm_control",
        arguments: {
          swarm_id: swarm.id,
          action: "title",
          title: "MCP Renamed",
        },
      },
    });
    assert.equal(
      JSON.parse(ctrlCall.result.content[0].text).state.title,
      "MCP Renamed",
    );

    const listCall = await rpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "xswarm_list", arguments: {} },
    });
    assert.ok(
      JSON.parse(listCall.result.content[0].text).swarms.some(
        (s) => s.id === swarm.id,
      ),
    );

    mcp.close();
  });

  it("runs real stdio child process round-trip via node src/mcp_server.mjs", async () => {
    const homeDir = makeTempDir("xswarm-mcp-proc-");
    const child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, "src", "mcp_server.mjs")],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, CROSS_SWARM_HOME: homeDir },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const lines = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const parts = buf.split("\n");
      buf = parts.pop();
      for (const p of parts) {
        if (p.trim()) lines.push(JSON.parse(p));
      }
    });

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    );
    child.stdin.end();

    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[0].result.serverInfo.name, "cross-swarm");
    assert.equal(lines[1].id, 2);
    assert.deepEqual(lines[1].result.tools.map(({ name }) => name), MCP_TOOLS.map(({ name }) => name));
  });
});

describe("CLI argument parsing", () => {
  it("parses serve, mcp, list, demo flags cleanly", () => {
    const a = parseArgs(["serve", "--port", "5123", "--open"]);
    assert.equal(a.command, "serve");
    assert.equal(a.flags.port, 5123);
    assert.equal(a.flags.open, true);

    const b = parseArgs(["demo", "--no-serve"]);
    assert.equal(b.command, "demo");
    assert.equal(b.flags.noServe, true);

    const c = parseArgs(["list", "--json"]);
    assert.equal(c.command, "list");
    assert.equal(c.flags.json, true);

    assert.throws(() => parseArgs(["serve", "--port", "99999"]));
  });
});
