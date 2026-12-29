import { readFileSync } from "node:fs";
import path from "node:path";
import { assertTopLevel } from "./recursion.mjs";
import { fileURLToPath } from "node:url";
import { computeGraph, computeProviderTotals } from "./board.mjs";
import { daemonFetch, resolveLiveDaemon } from "./daemon_client.mjs";
import { recommendPattern } from "./planner.mjs";
import { SwarmEngine } from "./swarm_engine.mjs";
import { worktreeCleanupReport } from "./worktrees.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const MAX_MCP_BUFFER_BYTES = 16 * 1024 * 1024;
const SERVER_INFO = {
  name: "cross-swarm",
  version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
};

export const MCP_TOOLS = [
  {
    name: "xswarm_providers",
    description:
      "List native and configured LLM providers, live provider health and alerts, the model catalog, and available swarm patterns.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Optional task description to also return a recommended pattern and team lineup.",
        },
        use_mock: {
          type: "boolean",
          description: "If true, recommend a mock-provider simulation lineup.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_list",
    description:
      "List all Cross-Swarm sessions stored in CROSS_SWARM_HOME sorted by most recently updated, plus active provider alerts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_create",
    description:
      "Create a new cross-model peer-to-peer swarm and optionally start it immediately with a kickoff brief. Auto-failover + loud alerts are enabled by default.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title for the swarm." },
        goal: {
          description:
            "Goal summary string or { title, line } object describing the target outcome.",
        },
        task: {
          type: "string",
          description:
            "Task description used to auto-recommend a pattern when pattern/members are omitted.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the working directory / repository.",
        },
        pattern: {
          type: "string",
          enum: ["focused", "maker_breaker", "review_panel", "full_swarm", "custom"],
          description: "Swarm team pattern preset.",
        },
        members: {
          type: "array",
          description:
            "Optional custom list of member specs ({ name, provider, model, effort, tier, role, mode, isolation, brief, allow_mcp }).",
          items: { type: "object" },
        },
        max_rounds: {
          type: "integer",
          minimum: 1,
          description: "Maximum total completed board turns before auto-wake pauses (CLI internal tool steps are counted separately).",
        },
        max_concurrent: {
          type: "integer",
          minimum: 1,
          description: "Maximum workers running in parallel.",
        },
        failover_policy: {
          type: "string",
          enum: ["auto", "pause"],
          description: 'Failover behavior on auth/quota errors: "auto" (default: auto-reroute + loud alert) or "pause" (pause member + loud alert).',
        },
        sealed: { type: "boolean", description: "Keep workers isolated from peer posts until reveal." },
        turn_timeout_ms: {
          type: "integer",
          minimum: 10000,
          description: "Hard wall-clock ceiling per worker turn in ms (default 900000 = 15 min).",
        },
        inactivity_timeout_ms: {
          type: "integer",
          minimum: 10000,
          description: "Inactivity timeout per turn with no streaming activity in ms (default 240000 = 4 min).",
        },
        budget_tokens: {
          type: "integer",
          minimum: 1000,
          description: "Optional non-cached+output token guardrail; auto-pauses the swarm cleanly when reached.",
        },
        compact_packets: {
          type: "boolean",
          description: "Send compact JSON context packets to workers to cut multi-round token overhead. Defaults to true; set false for smaller local models that prefer verbose prose instructions.",
        },
        synthesizer_debounce_ms: {
          type: "integer",
          minimum: 0,
          maximum: 60000,
          description: "Optional debounce window in ms for synthesizer/verifier roles after Round 1 while other peers are active (default 10000 for live providers).",
        },
        auto_start: {
          type: "boolean",
          description: "Post initial kickoff brief automatically (default true).",
        },
        use_mock: {
          type: "boolean",
          description: "Use the fast deterministic mock provider for all workers.",
        },
        initial_brief: {
          type: "string",
          description: "Optional explicit opening board message.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_post",
    description:
      "Post a message to a swarm board. Mentioning @member, @all, or @#channel wakes matching workers automatically.",
    inputSchema: {
      type: "object",
      required: ["swarm_id", "text"],
      properties: {
        swarm_id: { type: "string", description: "Target swarm ID." },
        text: {
          type: "string",
          description:
            "Message body. Include @member to wake specific peers.",
        },
        agent: {
          type: "string",
          description: 'Sender identity (default "coordinator").',
        },
        channel: {
          type: "string",
          description: 'Target board channel (default "main").',
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit structured tags (e.g. ['checkpoint']).",
        },
        idempotency_key: {
          type: "string",
          description: "Optional caller-supplied key to safely deduplicate retries after ambiguous transport errors.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_read",
    description:
      "Read a swarm's current state, members, board messages, @mention graph, provider alerts, pagination cursor/has_more, and token telemetry. Compact by default (pass compact=false for full activity_log history).",
    inputSchema: {
      type: "object",
      required: ["swarm_id"],
      properties: {
        swarm_id: { type: "string", description: "Swarm ID to inspect." },
        since: {
          type: "integer",
          minimum: 0,
          description: "Only return board messages with seq > since (default 0). Pass previous response's cursor to paginate without gaps.",
        },
        channel: {
          type: "string",
          description: "Optional channel filter (applied server-side before limit).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Maximum number of board messages to return (default 200).",
        },
        compact: {
          type: "boolean",
          description: "Trim verbose per-member activity logs and old events to save context tokens (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_wait",
    description:
      "Wait for new board messages after since_seq, or wait until the swarm finishes active turns / completes. Always surfaces active provider_alerts and pagination cursor/has_more. Use detail='delta' for ultra-lean ~300B incremental polls.",
    inputSchema: {
      type: "object",
      required: ["swarm_id"],
      properties: {
        swarm_id: { type: "string", description: "Swarm ID to wait on." },
        since_seq: {
          type: "integer",
          minimum: 0,
          description: "Wake as soon as board head exceeds since_seq (default 0). Pass previous response's cursor to paginate without skipping messages.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          maximum: 120000,
          description: "Maximum wait duration in milliseconds (default 15000).",
        },
        wait_for_idle: {
          type: "boolean",
          description:
            "If true, wait until no workers are active or queued (or timeout).",
        },
        compact: {
          type: "boolean",
          description: "Return compact member summaries & only messages after since_seq (default true).",
        },
        detail: {
          type: "string",
          enum: ["delta", "compact", "full"],
          description: "Response verbosity: 'delta' (~300B status + new messages + alerts only), 'compact' (default when compact=true), or 'full'.",
        },
        channel: {
          type: "string",
          description: "Optional channel filter for returned messages.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 2000,
          description: "Maximum number of new messages to return (default 200).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_add_member",
    description:
      "Add a new AI worker member to an existing swarm.",
    inputSchema: {
      type: "object",
      required: ["swarm_id", "name"],
      properties: {
        swarm_id: { type: "string", description: "Target swarm ID." },
        name: { type: "string", description: "Unique member handle (e.g. neon-audit)." },
        tier: { type: "string", description: "Optional catalog tier (e.g. sol-high, sonnet-high, opus-medium, opus-high, opus-xhigh, fable-high, neon-high, sim)." },
        provider: { type: "string", description: "Native or configured provider ID." },
        model: { type: "string", description: "Model ID." },
        effort: { type: "string", description: "Reasoning effort (low, medium, high, xhigh, max)." },
        role: { type: "string", description: "Member role (builder, maker, breaker, verifier, reviewer)." },
        mode: { type: "string", enum: ["read", "write"], description: "Permission mode." },
        isolation: { type: "string", enum: ["inherit", "worktree"], description: "Workspace isolation mode." },
        brief: { type: "string", description: "Role instructions for this member." },
        allow_mcp: { type: "array", items: { type: "string" }, description: "Operator-defined MCP profile IDs for Codex or Claude." },
        channels: {
          type: "array",
          items: { type: "string" },
          description: "Optional board channels this member subscribes to (default ['main']).",
        },
        use_mock: { type: "boolean", description: "Force mock simulator provider for this member." },
        wake: { type: "boolean", description: "If true and brief is provided, immediately post @name brief to wake them." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_control",
    description:
      "Control a swarm or member, including revealing a sealed board.",
    inputSchema: {
      type: "object",
      required: ["swarm_id", "action"],
      properties: {
        swarm_id: { type: "string", description: "Target swarm ID." },
        action: {
          type: "string",
          enum: [
            "pause",
            "resume",
            "reveal",
            "title",
            "extend_rounds",
            "ack_alert",
            "complete",
            "stop_member",
            "retry_member",
            "kill_member",
            "switch_model",
          ],
          description: "Control action to execute.",
        },
        title: { type: "string", description: 'New title (required for action="title").' },
        caller: { type: "string", description: "Name recorded when revealing the board. Defaults to coordinator." },
        max_rounds: { type: "integer", minimum: 1, description: 'New max_rounds ceiling (for action="extend_rounds").' },
        delta: { type: "integer", minimum: 1, description: 'Rounds to add if max_rounds omitted (default 12).' },
        alert_id: { type: "string", description: 'Optional specific alert ID to acknowledge (for action="ack_alert"; omit to ack all).' },
        reason: { type: "string", description: "Optional reason string (for complete or switch_model)." },
        member: {
          type: "string",
          description: "Target member name (required for stop_member, retry_member, kill_member, switch_model).",
        },
        provider: { type: "string", description: "New provider for switch_model." },
        model: { type: "string", description: "New model for switch_model." },
        effort: { type: "string", description: "New reasoning effort for switch_model." },
        tier: { type: "string", description: "Catalog tier shorthand for switch_model." },
        wake: { type: "boolean", description: "Wake member immediately after switch_model." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_bakeoff",
    description: "Create a sealed worktree Bake-Off, evaluate candidates in clean checkouts, read a blind or unblinded report, or apply a verified winner.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["create", "evaluate", "report", "apply"] },
        swarm_id: { type: "string", description: "Required for evaluate, report, and apply." },
        title: { type: "string" },
        goal: { description: "Goal string or { title, line } object." },
        cwd: { type: "string" },
        initial_brief: { type: "string" },
        members: { type: "array", items: { type: "object" } },
        check_command: { type: "string" },
        adversarial_command: { type: "string" },
        frozen_test_paths: { type: "array", items: { type: "string" } },
        auto_freeze_configs: { type: "boolean" },
        timeout_ms: { type: "integer", minimum: 1, maximum: 600000 },
        max_rounds: { type: "integer", minimum: 1 },
        max_concurrent: { type: "integer", minimum: 1 },
        budget_tokens: { type: "integer", minimum: 1 },
        compact_packets: { type: "boolean" },
        auto_start: { type: "boolean" },
        failover_policy: { type: "string", enum: ["auto", "pause"] },
        use_mock: { type: "boolean" },
        anonymize: { type: "boolean" },
        attempt_id: { type: "string", description: "Unblinded candidate identifier for apply." },
        blind_token: { type: "string", description: "Opaque candidate identifier for apply." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "xswarm_gc",
    description: "Archive and collect eligible worktrees. Force requires a specific swarm to collect an unapplied Bake-Off.",
    inputSchema: {
      type: "object",
      properties: { swarm_id: { type: "string" }, force: { type: "boolean" } },
      additionalProperties: false,
    },
  },
];

function compactState(state) {
  if (!state) return state;
  const members = {};
  for (const [k, m] of Object.entries(state.members || {})) {
    const { activity_log, ...rest } = m;
    members[k] = {
      ...rest,
      recent_activity: Array.isArray(activity_log) ? activity_log.slice(-3) : [],
    };
  }
  return { ...state, members };
}

function normalizeWaitDetail(rawDetail, compactFlag) {
  const low = typeof rawDetail === "string" ? rawDetail.trim().toLowerCase() : "";
  if (low === "delta" || low === "compact" || low === "full") return low;
  return compactFlag === false ? "full" : "compact";
}

function deriveActiveMembers(snap) {
  if (Array.isArray(snap?.active_members)) return snap.active_members;
  if (!snap?.state?.members) return [];
  return Object.values(snap.state.members)
    .filter((m) => m && m.name !== "coordinator" && m.provider !== "human" && !m.killed)
    .map((m) => ({
      name: m.name,
      provider: m.provider,
      model: m.model,
      status: m.status,
      activity: m.activity || "",
      board_turns: Number(m.board_turns ?? m.turns) || 0,
      errors: Number(m.errors) || 0,
    }));
}

function formatReadResult(snap, { since = 0, compact = false, detail = null } = {}) {
  const provider_alerts = snap.provider_alerts
    || (snap.state?.alerts || []).filter((a) => !a.acknowledged);
  const filteredMessages = (snap.messages || []).filter((m) => m.seq > since);
  const cursor = typeof snap.cursor === "number"
    ? snap.cursor
    : filteredMessages.length > 0
      ? filteredMessages[filteredMessages.length - 1].seq
      : since;
  const has_more = Boolean(snap.has_more);

  if (detail === "delta") {
    return {
      timedOut: snap.timedOut,
      reason: snap.reason,
      provider_alerts,
      swarm_id: snap.swarm_id || snap.state?.id,
      status: snap.status || snap.state?.status,
      paused: Boolean(snap.paused ?? snap.state?.paused),
      max_rounds: snap.max_rounds ?? snap.state?.max_rounds,
      post_count: snap.post_count ?? snap.state?.post_count,
      ...(snap.closed_by || snap.state?.closed_by
        ? {
            closed_by: snap.closed_by || snap.state?.closed_by,
            closed_seq: snap.closed_seq ?? snap.state?.closed_seq,
          }
        : {}),
      head: snap.head,
      cursor,
      has_more,
      open_questions_count:
        snap.open_questions_count ??
        (snap.state?.open_questions || []).filter((q) => !q.answered).length,
      active_members: deriveActiveMembers(snap),
      messages: filteredMessages,
      providerTotals: snap.providerTotals,
    };
  }

  if (!compact) {
    return {
      ...snap,
      cursor,
      has_more,
      provider_alerts,
    };
  }
  return {
    timedOut: snap.timedOut,
    reason: snap.reason,
    provider_alerts,
    head: snap.head,
    cursor,
    has_more,
    state: compactState(snap.state),
    messages: filteredMessages,
    graph: snap.graph,
    providerTotals: snap.providerTotals,
    events: (snap.events || []).slice(-15),
  };
}

async function executeViaDaemon(daemon, name, args = {}) {
  switch (name) {
    case "xswarm_providers": {
      const meta = await daemonFetch(daemon, "GET", "/api/meta");
      if (args.task) {
        const recommendation = await daemonFetch(daemon, "POST", "/api/recommend", {
          task: args.task,
          use_mock: Boolean(args.use_mock),
        });
        return { ...meta, recommendation };
      }
      return meta;
    }

    case "xswarm_list": {
      return await daemonFetch(daemon, "GET", "/api/swarms");
    }

    case "xswarm_create": {
      return await daemonFetch(daemon, "POST", "/api/swarms", {
        title: args.title,
        goal: args.goal,
        task: args.task,
        cwd: args.cwd,
        pattern: args.pattern,
        members: args.members,
        max_rounds: args.max_rounds,
        max_concurrent: args.max_concurrent,
        failover_policy: args.failover_policy,
        sealed: args.sealed,
        turn_timeout_ms: args.turn_timeout_ms,
        inactivity_timeout_ms: args.inactivity_timeout_ms,
        budget_tokens: args.budget_tokens,
        compact_packets: args.compact_packets ?? args.compact_packet,
        synthesizer_debounce_ms: args.synthesizer_debounce_ms,
        auto_start: args.auto_start,
        use_mock: Boolean(args.use_mock),
        initial_brief: args.initial_brief,
      });
    }

    case "xswarm_post": {
      return await daemonFetch(
        daemon,
        "POST",
        `/api/swarms/${encodeURIComponent(args.swarm_id)}/messages`,
        {
          agent: args.agent || "coordinator",
          text: args.text,
          channel: args.channel || "main",
          tags: args.tags,
          ...(args.idempotency_key ? { idempotency_key: args.idempotency_key } : {}),
        },
      );
    }

    case "xswarm_read": {
      const since = Math.max(0, Math.floor(Number(args.since) || 0));
      const limit = Math.max(1, Math.min(2000, Math.floor(Number(args.limit) || 200)));
      const qs = new URLSearchParams({
        since: String(since),
        limit: String(limit),
        tail: String(since === 0),
      });
      if (args.channel) {
        qs.set("channel", String(args.channel));
      }
      const snap = await daemonFetch(
        daemon,
        "GET",
        `/api/swarms/${encodeURIComponent(args.swarm_id)}?${qs.toString()}`,
      );
      const compact = args.compact !== false;
      return formatReadResult(snap, { since, compact });
    }

    case "xswarm_wait": {
      const sinceSeq = Math.max(0, Math.floor(Number(args.since_seq) || 0));
      const timeoutMs = Math.max(100, Math.min(Math.floor(Number(args.timeout_ms) || 15000), 120_000));
      const waitForIdle = Boolean(args.wait_for_idle);
      const detail = normalizeWaitDetail(args.detail, args.compact);
      const compact = detail !== "full";
      const qs = new URLSearchParams({
        since_seq: String(sinceSeq),
        timeout_ms: String(timeoutMs),
        wait_for_idle: String(waitForIdle),
        compact: String(compact),
        detail,
      });
      if (args.channel) {
        qs.set("channel", String(args.channel));
      }
      if (args.limit !== undefined) {
        qs.set("limit", String(Math.max(1, Math.min(2000, Math.floor(Number(args.limit) || 200)))));
      }
      // Guarantee generous HTTP proxy headroom (> timeout_ms, up to 135s for a 120s wait).
      const proxyTimeoutMs = timeoutMs + 15_000;
      const waited = await daemonFetch(
        daemon,
        "GET",
        `/api/swarms/${encodeURIComponent(args.swarm_id)}/wait?${qs.toString()}`,
        null,
        proxyTimeoutMs,
      );
      return formatReadResult(waited, { since: sinceSeq, compact, detail });
    }

    case "xswarm_add_member": {
      return await daemonFetch(
        daemon,
        "POST",
        `/api/swarms/${encodeURIComponent(args.swarm_id)}/members`,
        {
          name: args.name,
          tier: args.tier,
          provider: args.provider,
          model: args.model,
          effort: args.effort,
          role: args.role,
          mode: args.mode,
          isolation: args.isolation,
          brief: args.brief,
          allow_mcp: args.allow_mcp,
          channels: args.channels,
          use_mock: Boolean(args.use_mock),
          wake: Boolean(args.wake),
        },
      );
    }

    case "xswarm_control": {
      const action = String(args.action || "");
      const swarmId = encodeURIComponent(args.swarm_id);
      if (action === "reveal") {
        const { swarm } = await daemonFetch(daemon, "POST", `/api/swarms/${swarmId}/reveal`, { caller: args.caller });
        return { state: swarm };
      }
      if (["stop_member", "retry_member", "kill_member", "switch_model"].includes(action)) {
        if (!args.member || typeof args.member !== "string") {
          throw new Error(`"member" is required for action="${action}".`);
        }
        const mapped =
          action === "stop_member"
            ? "stop"
            : action === "retry_member"
              ? "retry"
              : action === "kill_member"
                ? "kill"
                : "switch_model";
        return await daemonFetch(
          daemon,
          "PATCH",
          `/api/swarms/${swarmId}/members/${encodeURIComponent(args.member)}`,
          {
            action: mapped,
            provider: args.provider,
            model: args.model,
            effort: args.effort,
            tier: args.tier,
            reason: args.reason,
            wake: Boolean(args.wake),
          },
        );
      }
      return await daemonFetch(daemon, "POST", `/api/swarms/${swarmId}/control`, {
        action,
        title: args.title,
        max_rounds: args.max_rounds,
        delta: args.delta,
        alert_id: args.alert_id,
        reason: args.reason,
      });
    }

    case "xswarm_bakeoff": {
      const { action, swarm_id, anonymize, ...options } = args;
      if (action === "create") return daemonFetch(daemon, "POST", "/api/bakeoffs", options);
      const route = `/api/swarms/${encodeURIComponent(swarm_id)}/bakeoff`;
      if (action === "report") return daemonFetch(daemon, "GET", `${route}?anonymize=${anonymize === true}`);
      return daemonFetch(daemon, "POST", `${route}/${action}`, options, 30 * 60_000);
    }

    case "xswarm_gc":
      return daemonFetch(daemon, "POST", "/api/gc", args);

    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

export async function executeToolCall(engine, name, args = {}, { useDaemonProxy = false } = {}) {
  if (["xswarm_create", "xswarm_add_member", "xswarm_control", "xswarm_post", "xswarm_gc"].includes(name) ||
      (name === "xswarm_bakeoff" && args.action !== "report")) {
    assertTopLevel();
  }
  if (name === "xswarm_bakeoff") {
    if (!["create", "evaluate", "report", "apply"].includes(args.action)) throw new Error("Invalid bake-off action.");
    if (args.action !== "create" && (typeof args.swarm_id !== "string" || !args.swarm_id.trim())) throw new Error("swarm_id is required.");
  }
  if (useDaemonProxy && engine?.homeDir) {
    const daemon = await resolveLiveDaemon(engine.homeDir);
    if (daemon) {
      return await executeViaDaemon(daemon, name, args);
    }
    // No live daemon owns homeDir; local engine owns runtime and can safely recover orphaned workers.
    try {
      engine.reconcileOrphanedWorkers?.(args.swarm_id || null, {
        force: true,
        reason: "local_hydration",
      });
    } catch {
      // Ignore if swarm_id is invalid or not yet created
    }
  }

  switch (name) {
    case "xswarm_providers": {
      const meta = engine.getMeta();
      if (args.task) {
        return {
          ...meta,
          recommendation: recommendPattern(args.task, {
            useMock: Boolean(args.use_mock),
          }),
        };
      }
      return meta;
    }

    case "xswarm_list": {
      return {
        swarms: engine.listSwarms(),
        provider_alerts: engine.getActiveAlerts(),
      };
    }

    case "xswarm_create": {
      const swarm = engine.createSwarm({
        title: args.title,
        goal: args.goal,
        task: args.task,
        cwd: args.cwd,
        pattern: args.pattern,
        members: args.members,
        max_rounds: args.max_rounds,
        max_concurrent: args.max_concurrent,
        failover_policy: args.failover_policy,
        sealed: args.sealed,
        turn_timeout_ms: args.turn_timeout_ms,
        inactivity_timeout_ms: args.inactivity_timeout_ms,
        budget_tokens: args.budget_tokens,
        compact_packets: args.compact_packets ?? args.compact_packet,
        synthesizer_debounce_ms: args.synthesizer_debounce_ms,
        auto_start: args.auto_start,
        useMock: Boolean(args.use_mock),
        initial_brief: args.initial_brief,
      });
      return {
        swarm,
        provider_alerts: engine.getActiveAlerts(swarm.id),
      };
    }

    case "xswarm_post": {
      const requestedAgent = String(args.agent || "coordinator").trim();
      const lowAgent = requestedAgent.toLowerCase();
      const safeAgent =
        lowAgent === "system" || lowAgent === "coordinator" || !requestedAgent
          ? "coordinator"
          : requestedAgent;
      if (safeAgent !== "coordinator") {
        const existingState = engine.store.loadMembers(args.swarm_id);
        if (!existingState) {
          throw new Error(`Swarm "${args.swarm_id}" not found.`);
        }
        if (!Object.hasOwn(existingState.members || {}, safeAgent)) {
          throw new Error(`Unknown swarm member "${safeAgent}".`);
        }
      }
      const message = engine.postMessage(args.swarm_id, {
        agent: safeAgent,
        text: args.text,
        channel: args.channel || "main",
        tags: args.tags,
        idempotencyKey: args.idempotency_key || null,
      });
      return {
        message,
        provider_alerts: engine.getActiveAlerts(args.swarm_id),
      };
    }

    case "xswarm_read": {
      const state = engine.store.loadMembers(args.swarm_id);
      if (!state) {
        throw new Error(`Swarm "${args.swarm_id}" not found.`);
      }
      const since = Math.max(0, Math.floor(Number(args.since) || 0));
      const limit = Math.max(1, Math.min(2000, Math.floor(Number(args.limit) || 200)));
      const board = engine.store.readBoard(args.swarm_id, {
        since,
        channel: args.channel || null,
        limit,
        tail: since === 0,
        includePagination: true,
      });
      const events = engine.store.readEvents(args.swarm_id, { limit: 100 });
      const fullBoard = engine.store.readBoard(args.swarm_id, {
        since: 0,
        limit: 2000,
        tail: true,
      });
      const compact = args.compact !== false;
      return formatReadResult(
        {
          state,
          head: board.head,
          cursor: board.cursor,
          has_more: board.has_more,
          messages: board.messages,
          graph: computeGraph(state, fullBoard.messages),
          events,
          providerTotals: computeProviderTotals(state),
          provider_alerts: (state.alerts || []).filter((a) => !a.acknowledged),
        },
        { since, compact },
      );
    }

    case "xswarm_wait": {
      const sinceSeq = Math.max(0, Math.floor(Number(args.since_seq) || 0));
      const detail = normalizeWaitDetail(args.detail, args.compact);
      const compact = detail !== "full";
      const waited = await engine.waitForUpdate(args.swarm_id, {
        sinceSeq,
        timeoutMs: Number(args.timeout_ms) || 15000,
        waitForIdle: Boolean(args.wait_for_idle),
        compact,
        detail,
        channel: args.channel || null,
        limit: args.limit !== undefined ? Number(args.limit) : null,
      });
      return formatReadResult(waited, { since: sinceSeq, compact, detail });
    }

    case "xswarm_add_member": {
      const member = engine.addMember(args.swarm_id, {
        name: args.name,
        tier: args.tier,
        provider: args.provider,
        model: args.model,
        effort: args.effort,
        role: args.role,
        mode: args.mode,
        isolation: args.isolation,
        brief: args.brief,
        allow_mcp: args.allow_mcp,
        channels: args.channels,
        use_mock: Boolean(args.use_mock),
        wake: Boolean(args.wake),
      });
      return { member };
    }

    case "xswarm_control": {
      const action = String(args.action || "");
      if (action === "reveal") return { state: engine.revealSwarm(args.swarm_id, { caller: args.caller }) };
      if (action === "pause") {
        return { state: engine.pauseSwarm(args.swarm_id), provider_alerts: engine.getActiveAlerts(args.swarm_id) };
      }
      if (action === "resume") {
        return { state: engine.resumeSwarm(args.swarm_id), provider_alerts: engine.getActiveAlerts(args.swarm_id) };
      }
      if (action === "title") {
        return { state: engine.setTitle(args.swarm_id, args.title) };
      }
      if (action === "extend_rounds") {
        return {
          state: engine.extendRounds(args.swarm_id, {
            maxRounds: args.max_rounds,
            delta: args.delta ?? 12,
          }),
          provider_alerts: engine.getActiveAlerts(args.swarm_id),
        };
      }
      if (action === "ack_alert") {
        return {
          state: engine.acknowledgeAlert(args.swarm_id, args.alert_id || null),
          provider_alerts: engine.getActiveAlerts(args.swarm_id),
        };
      }
      if (action === "complete") {
        return {
          state: engine.completeSwarm(args.swarm_id, args.reason || "Completed by coordinator"),
        };
      }
      if (action === "stop_member") {
        return { member: engine.stopMember(args.swarm_id, args.member) };
      }
      if (action === "retry_member") {
        return { member: engine.retryMember(args.swarm_id, args.member) };
      }
      if (action === "kill_member") {
        return { member: engine.killMember(args.swarm_id, args.member) };
      }
      if (action === "switch_model") {
        return {
          member: engine.switchModel(args.swarm_id, args.member, {
            provider: args.provider,
            model: args.model,
            effort: args.effort,
            tier: args.tier,
            reason: args.reason || "",
            wake: Boolean(args.wake),
          }),
        };
      }
      throw new Error(`Unsupported control action "${action}".`);
    }

    case "xswarm_bakeoff": {
      const { action, swarm_id, anonymize, ...options } = args;
      if (action === "create") return { swarm: engine.createBakeoff(options) };
      if (action === "report") return { report: engine.getBakeoffReport(swarm_id, { anonymized: anonymize === true }) };
      if (action === "evaluate") return { report: await engine.evaluateBakeoff(swarm_id, options) };
      return engine.applyBakeoffWinner(swarm_id, options);
    }

    case "xswarm_gc":
      return worktreeCleanupReport(engine.gcWorktrees({ swarmId: args.swarm_id, force: args.force }));

    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

export async function handleMcpMessage(engine, message, options = {}) {
  if (!message || typeof message !== "object") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid JSON-RPC request." },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = message.id ?? null;
  const method = message.method;

  if (!hasId) {
    return null;
  }

  try {
    if (method === "initialize") {
      const requestedVersion =
        typeof message.params?.protocolVersion === "string"
          ? message.params.protocolVersion
          : PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (method === "tools/call") {
      const toolName = message.params?.name;
      const toolArgs = message.params?.arguments || {};
      if (!toolName || typeof toolName !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name in tools/call." },
        };
      }
      try {
        const data = await executeToolCall(engine, toolName, toolArgs, options);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(data),
              },
            ],
            isError: false,
          },
        };
      } catch (toolErr) {
        const errMsg =
          toolErr instanceof Error ? toolErr.message : String(toolErr);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: errMsg }, null, 2),
              },
            ],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export function createMcpServer(
  engine,
  { input = process.stdin, output = process.stdout, useDaemonProxy = false } = {},
) {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;
  let closed = false;

  function writeMessage(payload) {
    if (closed || !payload) return;
    const json = JSON.stringify(payload);
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  }

  async function processRawJson(rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON." },
      });
      return;
    }

    const response = await handleMcpMessage(engine, parsed, { useDaemonProxy });
    if (response) {
      writeMessage(response);
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      let start = 0;
      while (
        start < buffer.length &&
        (buffer[start] === 0x0a || buffer[start] === 0x0d || buffer[start] === 0x20 || buffer[start] === 0x09)
      ) {
        start++;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) break;

      const firstLineEnd = buffer.indexOf(0x0a);
      const probe = buffer.subarray(0, Math.min(buffer.length, 64)).toString("ascii");
      if (/^[a-z0-9-]+:\s*/i.test(probe)) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(match[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MCP_BUFFER_BYTES) {
          buffer = Buffer.alloc(0);
          writeMessage({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid or oversized Content-Length header." },
          });
          break;
        }
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + length) break;
        const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
        buffer = buffer.subarray(bodyStart + length);
        void processRawJson(body);
      } else {
        if (firstLineEnd === -1) break;
        const line = buffer.subarray(0, firstLineEnd).toString("utf8");
        buffer = buffer.subarray(firstLineEnd + 1);
        void processRawJson(line);
      }
    }
  }

  const onData = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    buffer = Buffer.concat([buffer, buf]);
    if (buffer.length > MAX_MCP_BUFFER_BYTES) {
      buffer = Buffer.alloc(0);
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "MCP stdio buffer exceeded 16 MB limit." },
      });
      return;
    }
    drainBuffer();
  };

  const onEnd = () => {
    if (buffer.length > 0) {
      const remaining = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (remaining && remaining.startsWith("{")) {
        void processRawJson(remaining);
      }
    }
  };

  input.on("data", onData);
  input.on("end", onEnd);

  return {
    close() {
      closed = true;
      input.off("data", onData);
      input.off("end", onEnd);
    },
  };
}

export function runMcpStdio(options = {}) {
  const useDaemonProxy = options.useDaemonProxy !== false;
  const engine = new SwarmEngine({
    homeDir: options.homeDir,
    reconcileOrphans: !useDaemonProxy,
  });
  const server = createMcpServer(engine, {
    input: process.stdin,
    output: process.stdout,
    useDaemonProxy,
  });

  const shutdown = () => {
    server.close();
    engine.shutdown();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
  return { engine, server };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runMcpStdio();
}
