#!/usr/bin/env node
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonFetch, readDaemonInfo, resolveLiveDaemon } from "./daemon_client.mjs";
import { runMcpStdio } from "./mcp_server.mjs";
import { startServer } from "./server.mjs";
import { SwarmEngine } from "./swarm_engine.mjs";

const USAGE = `Cross-Swarm — Multi-LLM Real-Time Peer-to-Peer Swarm Daemon & MCP Server

Usage:
  cross-swarm serve [--port 4789] [--host 127.0.0.1] [--open] [--home <dir>]
  cross-swarm mcp [--home <dir>]
  cross-swarm list [--home <dir>] [--json]
  cross-swarm say <swarm_id> <agent> <text> [--channel main] [--no-wake] [--home <dir>]
  cross-swarm read <swarm_id> [--since 0] [--home <dir>] [--json]
  cross-swarm health [--home <dir>] [--json]
  cross-swarm demo [--port 4789] [--host 127.0.0.1] [--open] [--no-serve] [--home <dir>]
  cross-swarm help

Options:
  --port <n>      HTTP port (default: 4789)
  --host <addr>   Loopback bind address (default: 127.0.0.1)
  --open          Open the Cross-Swarm UI in the default browser
  --no-serve      For "demo": run the mock demo in the terminal and exit on completion
  --no-wake       For "say": post a checkpoint without waking peers
  --channel <ch>  For "say": target channel (default: main)
  --since <n>     For "read": only show messages after sequence #n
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

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--help" || token === "-h") {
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

  const engine = new SwarmEngine({
    homeDir: flags.home,
    reconcileOrphans: command === "serve" || command === "demo",
  });

  if (command === "list") {
    const swarms = engine.listSwarms();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ swarms }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSwarmTable(swarms)}\n`);
    }
    return;
  }

  if (command === "health") {
    const meta = engine.getMeta();
    const daemon = readDaemonInfo(engine.homeDir);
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
  runCli().catch((err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
