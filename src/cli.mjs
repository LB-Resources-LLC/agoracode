#!/usr/bin/env node
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { daemonFetch, resolveLiveDaemon } from "./daemon_client.mjs";
import { runMcpStdio } from "./mcp_server.mjs";
import { assertTopLevel } from "./recursion.mjs";
import { startServer } from "./server.mjs";
import { SwarmEngine } from "./swarm_engine.mjs";
import { PATTERNS, resolveTier } from "./planner.mjs";
import { worktreeCleanupReport } from "./worktrees.mjs";
import { buildDiagnostics, buildGitHubIssueUrl, formatDiagnosticMarkdown } from "./doctor.mjs";

const USAGE = `AgoraCode — Real-time peer-to-peer swarm daemon and MCP server

Usage:
  cross-swarm serve [--port 4789] [--host 127.0.0.1] [--open] [--home <dir>]
  cross-swarm mcp [--home <dir>]
  cross-swarm run <spec.json> [--sealed] [--budget-tokens <n>] [--allow-mcp <profile,...>] [--watch] [--json | --jsonl] [--open] [--no-daemon]
  cross-swarm run --goal <text> [--pattern <name>] [--team <tier,tier,...>] [--compact] [same options as run with a spec]
  cross-swarm attach <swarm_id> [--since <n>] [--follow] [--json | --jsonl] [--no-daemon]
  cross-swarm reveal <swarm_id> [--json] [--no-daemon]
  cross-swarm gc [--swarm <id>] [--force] [--json]
  cross-swarm bakeoff <swarm_id> [--evaluate | --apply <attempt_id_or_blind_token>] [--anonymize] [--json] [--no-daemon]
  cross-swarm list [--home <dir>] [--json]
  cross-swarm say <swarm_id> <agent> <text> [--channel main] [--no-wake] [--home <dir>]
  cross-swarm read <swarm_id> [--since 0] [--home <dir>] [--json]
  cross-swarm health [--home <dir>] [--json]
  cross-swarm doctor [--home <dir>] [--json] [--open]
  cross-swarm bug-report [--home <dir>] [--json] [--open]
  cross-swarm demo [--port 4789] [--host 127.0.0.1] [--open] [--no-serve] [--home <dir>]
  cross-swarm help

Options:
  --port <n>      HTTP port (default: 4789)
  --host <addr>   Loopback bind address (default: 127.0.0.1)
  --open          Open the Cross-Swarm UI in the default browser
  --no-serve      For "demo": run the mock demo in the terminal and exit on completion
  --no-wake       For "say": post a checkpoint without waking peers
  --channel <ch>  For "say": target channel (default: main)
  --since <n>     For "read" and "attach": only show messages after sequence #n
  --compact       Send compact context packets
  --sealed        Keep peers' posts hidden until reveal
  --budget-tokens <n>  Pause after n non-cached input and output tokens
  --allow-mcp <profile,...>  Enable operator profiles for eligible Codex and Claude members
  --watch         Print board messages during a run
  --follow        Wait for the attached swarm to become idle
  --jsonl         Print board messages and run status as newline-delimited JSON
  --no-daemon     Use the local engine without connecting to the daemon
  --home <dir>    Override CROSS_SWARM_HOME storage directory
  --json          Output raw JSON
`;

export function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const flags = {
    port: 4789,
    host: "127.0.0.1",
    open: false,
    noServe: false,
    noWake: false,
    json: false,
    channel: "main",
    since: 0,
    home: undefined,
    help: false,
  };
  let command = "";
  const positionals = [];
  const newSwitches = new Set(["compact", "watch", "jsonl", "no-daemon", "follow", "force", "evaluate", "anonymize", "sealed"]);
  const newValues = new Set(["goal", "pattern", "team", "swarm", "apply", "budget-tokens", "allow-mcp"]);

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const name = token.startsWith("--") ? token.slice(2).split("=")[0] : null;
    if (newValues.has(name)) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : args[++i];
      if (!value || (value.startsWith("--") && (name !== "goal" || !/\s/.test(value)) && !token.includes("="))) {
        throw new Error(`--${name} requires a value.`);
      }
      flags[name] = value;
    } else if (newSwitches.has(name) && token === `--${name}`) {
      flags[name] = true;
    } else if (token === "--help" || token === "-h") {
      flags.help = true;
    } else if (token === "--open") {
      flags.open = true;
    } else if (token === "--no-serve") {
      flags.noServe = true;
    } else if (token === "--no-wake") {
      flags.noWake = true;
    } else if (token === "--json") {
      flags.json = true;
    } else if (token === "--channel" && args[i + 1]) {
      flags.channel = args[++i];
    } else if (token.startsWith("--channel=")) {
      flags.channel = token.slice("--channel=".length);
    } else if (token === "--since" && args[i + 1]) {
      flags.since = Math.max(0, Number(args[++i]) || 0);
    } else if (token.startsWith("--since=")) {
      flags.since = Math.max(0, Number(token.slice("--since=".length)) || 0);
    } else if (token === "--port" && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${args[i]}"`);
      }
      flags.port = parsed;
    } else if (token.startsWith("--port=")) {
      const raw = token.slice("--port=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: "${raw}"`);
      }
      flags.port = parsed;
    } else if (token === "--host" && args[i + 1]) {
      flags.host = args[++i];
    } else if (token.startsWith("--host=")) {
      flags.host = token.slice("--host=".length);
    } else if (token === "--home" && args[i + 1]) {
      flags.home = path.resolve(args[++i]);
    } else if (token.startsWith("--home=")) {
      flags.home = path.resolve(token.slice("--home=".length));
    } else if (!command && !token.startsWith("-")) {
      command = token;
    } else if (command && !token.startsWith("-")) {
      positionals.push(token);
    } else {
      throw new Error(`Unknown argument: "${token}"`);
    }
  }

  return {
    command: flags.help ? "help" : command || "serve",
    flags,
    positionals,
  };
}

function buildRunSpec(filename, flags, engine) {
  if (Boolean(filename) === Boolean(flags.goal)) throw new Error("Supply a JSON spec or --goal.");
  const spec = filename ? JSON.parse(readFileSync(filename, "utf8")) : { goal: flags.goal };
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("Run spec must be a JSON object.");
  if (flags.pattern) {
    if (!Object.hasOwn(PATTERNS, flags.pattern)) throw new Error(`Unknown pattern ${flags.pattern}.`);
    spec.pattern = flags.pattern;
  }
  if (flags.team) {
    const { configured } = engine.getProviderSettings();
    spec.members = flags.team.split(",").map((entry, index) => {
      const tier = entry.trim();
      if (!tier) throw new Error("Team tiers cannot be empty.");
      if (!configured.some(({ id }) => tier === `configured:${id}`)) resolveTier(tier, { strict: true });
      return { name: `worker-${index + 1}`, tier, role: index === 0 ? "maker" : "reviewer", mode: index === 0 ? "write" : "read" };
    });
  }
  if (flags.compact) spec.compact_packets = true;
  if (flags.sealed) spec.sealed = true;
  if (flags["budget-tokens"] !== undefined) {
    spec.budget_tokens = Number(flags["budget-tokens"]);
    if (!Number.isSafeInteger(spec.budget_tokens) || spec.budget_tokens <= 0) throw new Error("--budget-tokens requires a positive integer.");
  }
  if (flags["allow-mcp"] !== undefined) spec.allow_mcp = flags["allow-mcp"].split(",").map((id) => id.trim());
  return { ...spec, cwd: path.resolve(spec.cwd || process.cwd()), idempotency_key: spec.idempotency_key ?? crypto.randomUUID() };
}

function writeBoardMessage(message, jsonl) {
  process.stdout.write(jsonl ? `${JSON.stringify({ type: "message", ...message })}\n` : `[#${message.seq}] @${message.agent}: ${message.text}\n`);
}

function swarmExitStatus({ state }) {
  const workers = Object.values(state.members).filter((member) => member.provider !== "human");
  if (state.paused || (state.status !== "completed" && workers.reduce((sum, member) => sum + (member.board_turns ?? member.turns ?? 0), 0) >= state.max_rounds)) return 2;
  if (workers.some((member) => !member.killed && (member.status === "error" || member.pause_reason === "provider_error"))) return 1;
  return 0;
}

async function followBoard(engine, daemon, id, { follow, print, jsonl, signal, since = 0 }) {
  const endpoint = `/api/swarms/${encodeURIComponent(id)}`;
  let cursor = since;
  const messages = [];
  const drain = async () => {
    let snapshot;
    do {
      signal.throwIfAborted();
      snapshot = daemon ? await daemonFetch(daemon, "GET", `${endpoint}?since=${cursor}&limit=200&tail=false&graph=false`)
        : engine.getSnapshot(id, { since: cursor, limit: 200, tail: false, includeGraph: false });
      if (!snapshot) throw new Error(`Swarm ${id} was not found.`);
      if (print) for (const message of snapshot.messages) writeBoardMessage(message, jsonl);
      else if (print === null) messages.push(...snapshot.messages);
      cursor = snapshot.cursor;
    } while (snapshot.has_more);
    return print === null ? { ...snapshot, messages } : snapshot;
  };
  const done = ({ state, idle }) => state.status !== "running" && idle && !Object.values(state.members).some((m) => m.status === "working");
  let snapshot = await drain();
  if (!follow || done(snapshot)) return snapshot;
  if (!daemon) {
    do {
      await delay(125, undefined, { signal });
      snapshot = await drain();
    } while (!done(snapshot));
    return snapshot;
  }

  const response = await fetch(new URL(`${endpoint}/stream?notify_only=true`, daemon.url), {
    headers: { "X-Cross-Swarm-Token": daemon.token }, signal, redirect: "error",
  });
  if (!response.ok) throw new Error(`Swarm stream returned HTTP ${response.status}.`);
  for await (const _ of response.body) {
    // Events are wake hints. Cursor pagination is authoritative across reconnects and final turns.
    snapshot = await drain();
    if (done(snapshot)) return snapshot;
  }
  snapshot = await drain();
  if (!done(snapshot)) throw new Error("Swarm stream disconnected. Reattach to follow the stored board.");
  return snapshot;
}

async function directCommand(engine, command, flags, positionals) {
  const [target] = positionals;
  if (positionals.length > 1 || (command === "gc" && target) ||
      (["bakeoff", "attach", "reveal"].includes(command) && !target)) throw new Error(`Invalid ${command} arguments.`);
  if (command === "bakeoff" && flags.apply && flags.evaluate) throw new Error("Use --evaluate or --apply separately.");
  const daemon = flags["no-daemon"] ? null : await resolveLiveDaemon(engine.homeDir);
  const route = `/api/swarms/${encodeURIComponent(target)}/bakeoff`;
  let result;
  if (command === "gc") {
    const spec = { swarm_id: flags.swarm, force: Boolean(flags.force) };
    result = daemon ? await daemonFetch(daemon, "POST", "/api/gc", spec)
      : worktreeCleanupReport(engine.gcWorktrees({ swarmId: spec.swarm_id, force: spec.force }));
    result.attempts = result.results ?? result.attempts;
  } else if (command === "reveal") {
    result = daemon ? await daemonFetch(daemon, "POST", `/api/swarms/${encodeURIComponent(target)}/reveal`, {})
      : { swarm: engine.revealSwarm(target) };
  } else if (command === "bakeoff") {
    const options = { anonymized: Boolean(flags.anonymize) };
    const waitMs = 30 * 60_000;
    if (flags.apply) {
      const selector = flags.apply.startsWith("blind_") ? { blind_token: flags.apply } : { attempt_id: flags.apply };
      result = daemon ? await daemonFetch(daemon, "POST", `${route}/apply`, selector, waitMs)
        : await engine.applyBakeoffWinner(target, selector);
    } else {
      if (flags.evaluate) {
        if (daemon) await daemonFetch(daemon, "POST", `${route}/evaluate`, {}, waitMs);
        else await engine.evaluateBakeoff(target);
      }
      result = daemon ? (await daemonFetch(daemon, "GET", `${route}?anonymize=${options.anonymized}`)).report
        : engine.getBakeoffReport(target, options);
    }
  } else {
    let id = target;
    let observer;
    let createdLocally = false;
    const controller = new AbortController();
    const detach = () => controller.abort();
    process.on("SIGINT", detach);
    try {
      if (command === "run") {
        const spec = buildRunSpec(target, flags, engine);
        const swarm = daemon ? (await daemonFetch(daemon, "POST", spec.bakeoff ? "/api/bakeoffs" : "/api/swarms", spec)).swarm
          : spec.bakeoff ? engine.createBakeoff(spec) : engine.createSwarm(spec);
        id = swarm.id;
        createdLocally = !daemon;
        if (!flags.json || flags.jsonl) process.stdout.write(flags.jsonl ? `${JSON.stringify({ type: "swarm", id })}\n` : `Swarm ${id}\n`);
        if (flags.open) {
          observer = daemon || await startServer(engine, { port: 0 });
          openBrowser(`${observer.url}/?swarm=${encodeURIComponent(id)}`);
        }
      }
      const snapshot = await followBoard(engine, daemon, id, {
        follow: command === "run" || flags.follow, since: flags.since,
        print: flags.json && !flags.jsonl ? (command === "attach" ? null : false) : command === "attach" || flags.watch || flags.jsonl,
        jsonl: flags.jsonl, signal: controller.signal,
      });
      if (command === "attach") {
        if (flags.json && !flags.jsonl) process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
        return 0;
      }
      const status = snapshot.state.status;
      const output = { type: "status", status, id };
      process.stdout.write(flags.json || flags.jsonl ? `${JSON.stringify(output)}\n` : `Swarm ${id}: ${status}\n`);
      return swarmExitStatus(snapshot);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      if (createdLocally) engine.pauseSwarm(id);
      return 130;
    } finally {
      process.off("SIGINT", detach);
      if (createdLocally) engine.shutdown();
      observer?.server?.closeAllStreams();
      observer?.server?.close();
    }
  }
  if (flags.json || command === "bakeoff") process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (command === "reveal") process.stdout.write(`Swarm ${result.swarm.id}: ${result.swarm.phase}\n`);
  else for (const attempt of result.attempts) {
    process.stdout.write(`${attempt.swarm_id}/${attempt.attempt_id} ${attempt.removed ? "removed" : `retained (${attempt.reason})`}\n`);
  }
  return 0;
}

function openBrowser(url) {
  try {
    const windows = process.platform === "win32";
    const systemRoot = process.env.SystemRoot;
    const command = windows
      ? (systemRoot ? path.join(systemRoot, "System32", "rundll32.exe") : "rundll32.exe")
      : process.platform === "darwin" ? "open" : "xdg-open";
    const args = windows ? ["url.dll,FileProtocolHandler", url] : [url];
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => {});
    child.unref();
  } catch {
    // Non-fatal if browser launch fails in headless environments
  }
}

function formatSwarmTable(swarms) {
  if (!swarms.length) {
    return "No swarms found.";
  }
  const rows = [
    ["ID", "STATUS", "PATTERN", "MEMBERS", "POSTS", "ALERTS", "TITLE"],
    ...swarms.map((s) => [
      s.id || "",
      s.status || "",
      s.pattern || "",
      String(s.member_count ?? 0),
      String(s.post_count ?? 0),
      String(s.alert_count ?? 0),
      (s.title || "").slice(0, 44),
    ]),
  ];
  const widths = rows[0].map((_, idx) =>
    Math.max(...rows.map((r) => r[idx].length)),
  );
  return rows
    .map((r, rowIdx) => {
      const line = r.map((cell, i) => cell.padEnd(widths[i])).join("  ");
      if (rowIdx === 0) {
        const sep = widths.map((w) => "-".repeat(w)).join("  ");
        return `${line}\n${sep}`;
      }
      return line;
    })
    .join("\n");
}

function wireGracefulShutdown(engine, server) {
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    engine.shutdown();
    server.closeAllStreams?.();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export async function runCli(argv = process.argv.slice(2)) {
  const { command, flags, positionals } = parseArgs(argv);

  if (command === "help") {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "mcp") {
    runMcpStdio({ homeDir: flags.home });
    return;
  }
  if (["run", "say", "demo", "gc", "reveal", "serve"].includes(command) ||
      (command === "bakeoff" && (flags.apply || flags.evaluate))) assertTopLevel();

  const engine = new SwarmEngine({
    homeDir: flags.home,
    reconcileOrphans: command === "serve" || command === "demo",
  });

  if (["run", "attach", "gc", "reveal", "bakeoff"].includes(command)) return directCommand(engine, command, flags, positionals);

  if (command === "list") {
    const swarms = engine.listSwarms();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ swarms }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSwarmTable(swarms)}\n`);
    }
    return;
  }

  if (command === "doctor" || command === "bug-report") {
    const daemon = await resolveLiveDaemon(engine.homeDir);
    const report = buildDiagnostics(engine, { daemon });
    const issueUrl = buildGitHubIssueUrl(report);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ...report, github_issue_url: issueUrl }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatDiagnosticMarkdown(report)}\n\n`);
      process.stdout.write(`Pre-filled GitHub Bug Report URL (inspect before submitting — zero data sent automatically):\n${issueUrl}\n`);
    }
    if (flags.open) {
      openBrowser(issueUrl);
    }
    return;
  }

  if (command === "health") {
    const meta = engine.getMeta();
    const daemon = await resolveLiveDaemon(engine.homeDir);
    const safeDaemon = daemon
      ? { pid: daemon.pid, url: daemon.url, started_at: daemon.started_at, has_token: Boolean(daemon.token) }
      : null;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ providers: meta.providers, active_alerts: meta.active_alerts, daemon: safeDaemon }, null, 2)}\n`);
    } else {
      process.stdout.write(`Cross-Swarm Home: ${meta.homeDir}\n`);
      process.stdout.write(`Live Daemon     : ${daemon ? `${daemon.url} (pid ${daemon.pid})` : "not registered"}\n`);
      for (const [prov, info] of Object.entries(meta.providers || {})) {
        process.stdout.write(`  - ${prov.padEnd(8)} available=${Boolean(info.available)} health=${info.health || "ok"} (${info.bin || "missing"})\n`);
      }
      if (meta.active_alerts?.length) {
        process.stdout.write(`Active Provider Alerts (${meta.active_alerts.length}):\n`);
        for (const a of meta.active_alerts) {
          process.stdout.write(`  ! [${a.severity}] ${a.provider} (${a.member}): ${a.message}\n`);
        }
      }
    }
    return;
  }

  if (command === "say") {
    const [swarmId, rawAgent, ...rest] = positionals;
    const agent = String(rawAgent || "").trim();
    const text = rest.join(" ").trim();
    if (!swarmId || !agent || !text) {
      throw new Error("Usage: cross-swarm say <swarm_id> <agent> <text>");
    }
    const daemon = await resolveLiveDaemon(engine.homeDir);
    if (daemon) {
      const data = await daemonFetch(
        daemon,
        "POST",
        `/api/swarms/${encodeURIComponent(swarmId)}/messages`,
        {
          agent,
          text,
          channel: flags.channel || "main",
          wake: !flags.noWake,
          idempotency_key: crypto.randomUUID(),
        },
      );
      const postedAs = data.message?.agent || agent;
      process.stdout.write(`Posted #${data.message?.seq} via daemon as ${postedAs}\n`);
      return;
    }
    if (agent.toLowerCase() === "system") {
      throw new Error('Cannot post as reserved agent "system".');
    }
    const state = engine.store.loadMembers(swarmId);
    if (!state) {
      throw new Error(`Swarm "${swarmId}" not found.`);
    }
    if (agent !== "coordinator" && !Object.hasOwn(state.members || {}, agent)) {
      throw new Error(`Unknown swarm member "${agent}".`);
    }
    const msg = engine.store.appendMessage(swarmId, {
      agent,
      text,
      channel: flags.channel || "main",
    });
    process.stdout.write(`Posted #${msg.seq} to board as ${msg.agent}\n`);
    return;
  }

  if (command === "read") {
    const [swarmId] = positionals;
    if (!swarmId) {
      throw new Error("Usage: cross-swarm read <swarm_id> [--since 0]");
    }
    const board = engine.store.readBoard(swarmId, { since: flags.since, limit: 200 });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(board, null, 2)}\n`);
    } else {
      for (const m of board.messages) {
        process.stdout.write(`[#${m.seq}] @${m.agent} (${m.time}):\n${m.text}\n\n`);
      }
    }
    return;
  }

  if (command === "serve") {
    const started = await startServer(engine, {
      port: flags.port,
      host: flags.host,
      registerDaemon: true,
    });
    const meta = engine.getMeta();
    const available = Object.entries(meta.providers || {})
      .filter(([, info]) => info?.available)
      .map(([name]) => name)
      .join(", ");
    process.stdout.write(
      `Cross-Swarm UI & API listening at ${started.url}\n` +
        `Data directory : ${meta.homeDir}\n` +
        `Providers ready: ${available || "mock"}\n`,
    );
    if (flags.open) {
      openBrowser(started.url);
    }
    wireGracefulShutdown(engine, started.server);
    return;
  }

  if (command === "demo") {
    if (flags.noServe) {
      engine.on("update", (ev) => {
        if (ev.type === "message" && ev.payload?.message) {
          const m = ev.payload.message;
          process.stdout.write(`[#${m.seq}] ${m.agent}: ${m.text}\n`);
        } else if (ev.type === "activity" && ev.payload?.entry) {
          process.stdout.write(
            `  · ${ev.payload.member}: ${ev.payload.entry.summary}\n`,
          );
        }
      });
      const swarm = engine.seedDemoSwarm();
      process.stdout.write(`Started demo swarm ${swarm.id}...\n`);
      const res = await engine.waitForUpdate(swarm.id, {
        sinceSeq: 1,
        timeoutMs: 20_000,
        waitForIdle: true,
      });
      process.stdout.write(
        `Demo finished (status=${res.state?.status || "unknown"}, posts=${res.head || 0}).\n`,
      );
      engine.shutdown();
      return;
    }

    const started = await startServer(engine, {
      port: flags.port,
      host: flags.host,
      registerDaemon: true,
    });
    const swarm = engine.seedDemoSwarm();
    const demoUrl = `${started.url}/?swarm=${encodeURIComponent(swarm.id)}`;
    process.stdout.write(
      `Cross-Swarm live demo running!\n` +
        `Swarm ID: ${swarm.id}\n` +
        `Open UI : ${demoUrl}\n`,
    );
    if (flags.open) {
      openBrowser(demoUrl);
    }
    wireGracefulShutdown(engine, started.server);
    return;
  }

  throw new Error(`Unknown command "${command}". Run "cross-swarm help" for usage.`);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runCli().then((status) => { if (typeof status === "number") process.exitCode = status; }).catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
