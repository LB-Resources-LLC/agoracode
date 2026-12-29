import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  SwarmStore,
  computeGraph,
  computeProviderTotals,
  defaultHome,
  extractMentions,
  extractStopDirective,
  isNoopReply,
  safePathSegment,
} from "./board.mjs";
import { isPidAlive, readDaemonInfo } from "./daemon_client.mjs";
import {
  PATTERNS,
  getPatternMembers,
  listPatterns,
  recommendPattern,
  resolveRouteSpec,
  resolveTier,
} from "./planner.mjs";
import {
  AGY_PACKET_BUDGET,
  PROVIDER_CATALOG,
  PROVIDER_FIX_COMMANDS,
  classifyProviderError,
  configuredCatalog,
  isFailoverProvider,
  getFailoverRoute,
  probeProviders,
  runProviderTurn,
  testConfiguredProvider,
  windowsArgumentLength,
} from "./runners.mjs";
import { ProviderConfigError, readProviderConfig, updateProviderConfig } from "./provider_config.mjs";
import {
  gcWorktrees, gitOutput, isGitRepo, prepareWorkspace, readAttemptManifest, removeWorktree,
  resolveBaseSha, rollbackWorktrees, saveAttemptManifest, snapshotRepoState,
} from "./worktrees.mjs";
import { bakeoffBlindAliases, bakeoffReport, blindToken, evaluateInReplay, evidenceFiles, normalizeEvidence, readAttemptPatch, verifyInReplay } from "./bakeoff.mjs";
import { withSwarmLock, withSwarmLockSync } from "./swarm_lock.mjs";
import { listWorkerMcpProfiles, resolveWorkerMcp } from "./worker_mcp.mjs";

const SAFE_MEMBER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
const STOP_ROLE_RE = /(verifier|breaker|reviewer|lead|coordinator|synth)/i;
const SYNTHESIZER_ROLE_RE = /(?:synth|verif|integrat)/i;
const DEFAULT_SYNTH_DEBOUNCE_MS = 10_000;
const MAX_PROMPT_FEED_CHARS = 18_000;
const ACTIVITY_DISK_THROTTLE_MS = 1_200;
const MAX_AUTO_FAILOVERS_PER_MEMBER = 2;
const MAX_AUTO_BUMP_ROUNDS = 100;

export class EngineError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "EngineError";
    this.statusCode = statusCode;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function sanitizeMemberName(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!cleaned || !SAFE_MEMBER_NAME_RE.test(cleaned)) {
    throw new EngineError(
      `Invalid member name "${raw}". Use 1-40 alphanumeric, "-" or "_" characters.`,
      400,
    );
  }
  if (cleaned === "all" || cleaned === "system") {
    throw new EngineError(`Member name "${cleaned}" is reserved.`, 400);
  }
  return cleaned;
}

function makeCoordinatorMember(cwd) {
  return {
    name: "coordinator",
    provider: "human",
    model: "user",
    effort: "",
    role: "coordinator",
    mode: "read",
    isolation: "inherit",
    brief: "",
    status: "waiting",
    activity: "",
    activity_log: [],
    session_id: null,
    cwd: cwd || "",
    worktree: null,
    branch: null,
    channels: ["main"],
    last_read_seq: 0,
    turns: 0,
    board_turns: 0,
    provider_steps: 0,
    posts: 0,
    errors: 0,
    last_error: "",
    last_error_code: "",
    failover: null,
    provider_usage: {},
    tokens: { input: 0, cache_read: 0, output: 0 },
    wall_ms: 0,
    killed: false,
  };
}

function resolveMemberRoute(spec, { configured, useMock }) {
  if (!useMock) {
    const id = spec.tier?.startsWith?.("configured:") ? spec.tier.slice("configured:".length) : spec.provider;
    const entry = configured.find((candidate) => candidate.id === id);
    if (entry) {
      if (spec.provider && spec.provider !== id) throw new Error("Configured tier does not match the selected provider.");
      return { provider: id, model: entry.model, effort: "", configured: entry };
    }
  }
  return resolveRouteSpec(spec, { useMock });
}

function normalizeMemberSpec(spec, { repoCwd, useMock = false, homeDir, configured, bakeoff, defaultMcp = [] }) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new EngineError("Member must be an object.");
  const name = sanitizeMemberName(spec.name);
  if (name === "coordinator") {
    return makeCoordinatorMember(repoCwd);
  }

  let route;
  try {
    route = resolveMemberRoute(
      {
        tier: spec.tier,
        provider: spec.provider,
        model: spec.model,
        effort: spec.effort,
      },
      { useMock, configured },
    );
  } catch (err) {
    throw new EngineError(err instanceof Error ? err.message : String(err), 400);
  }

  const isApi = route.configured?.type === "openai";
  const mode = isApi || spec.mode === "read" || route.configured?.mode === "read" ? "read" : "write";
  if (mode === "read" && route.configured?.mode === "write") {
    throw new EngineError("The configured CLI requires a write member.", 400);
  }
  const allowMcp = spec.allow_mcp !== undefined ? spec.allow_mcp : ["codex", "claude"].includes(route.provider) ? defaultMcp : [];
  validateWorkerMcp({ provider: route.provider, mode, homeDir, allowMcp });
  if (bakeoff && mode !== "write") throw new EngineError("Bake-off contestants require a write-capable CLI.");
  const isolation = !isApi && (bakeoff || spec.isolation === "worktree") ? "worktree" : "inherit";
  const baseCwd = bakeoff ? repoCwd : path.resolve(spec.cwd || repoCwd || process.cwd());
  if (isolation === "worktree" && !isGitRepo(baseCwd)) throw new EngineError("An isolated workspace requires a Git repository.");

  const channels =
    Array.isArray(spec.channels) && spec.channels.length > 0
      ? [...new Set(spec.channels.map((c) => String(c).trim()).filter(Boolean))]
      : ["main"];
  if (!channels.includes("main")) {
    channels.unshift("main");
  }

  return {
      name,
      provider: String(route.provider),
      model: String(route.model),
      effort: String(route.effort || ""),
      role: String(spec.role || "worker"),
      mode,
      isolation,
      brief: String(spec.brief || ""),
      status: "waiting",
      activity: "",
      activity_log: [],
      session_id: null,
      cwd: baseCwd,
      allow_mcp: [...new Set(allowMcp)],
      channels,
      last_read_seq: 0,
      turns: 0,
      board_turns: 0,
      provider_steps: 0,
      posts: 0,
      errors: 0,
      last_error: "",
      last_error_code: "",
      failover: null,
      provider_usage: {},
      tokens: { input: 0, cache_read: 0, output: 0 },
      wall_ms: 0,
      killed: false,
  };
}

function prepareMember(member, { swarmId, homeDir, bakeoff, onCreated }) {
  const ws = prepareWorkspace({ cwd: member.cwd, memberName: member.name, isolation: member.isolation,
    swarmId, homeDir, onCreated, ...(bakeoff ? { baseSha: bakeoff.base_sha, freshPath: true, failClosed: true } : {}) });
  return { fallbackReason: ws.fallbackReason, member: { ...member, cwd: ws.cwd,
    isolation: ws.worktree ? "worktree" : "inherit", worktree: ws.worktree, branch: ws.branch,
    base_sha: ws.base_sha, attempt_id: ws.attempt_id ?? null } };
}

function evidenceFingerprint(evidence) {
  return crypto.createHash("sha256").update(JSON.stringify(normalizeEvidence(evidence))).digest("hex");
}

function recordLineage(attempt, member) {
  const { provider, model, effort, failover } = member;
  attempt.lineage = { provider, model, effort, failover: failover ? {
    from_provider: failover.from_provider, from_model: failover.from_model, from_effort: failover.from_effort,
    to_provider: failover.to_provider, to_model: failover.to_model, to_effort: failover.to_effort,
    reason: failover.reason, at: failover.at,
  } : null };
  attempt.mixed_model = Boolean(failover) || Object.keys(member.provider_usage || {}).length > 1;
}

function validateWorkerMcp(options) {
  try {
    resolveWorkerMcp(options);
  } catch (error) {
    throw new EngineError(error.message);
  }
}

function normalizeGoal(goal, title, task) {
  if (goal && typeof goal === "object") {
    return {
      title: String(goal.title || title || "Swarm Goal"),
      line: String(goal.line || task || goal.title || title || ""),
    };
  }
  if (typeof goal === "string" && goal.trim()) {
    return {
      title: String(title || goal.trim().slice(0, 80)),
      line: goal.trim(),
    };
  }
  return {
    title: String(title || "Swarm Goal"),
    line: String(task || title || "Collaborate to complete the objective."),
  };
}

function buildDefaultKickoff(pattern, goal, workerMembers) {
  if (!workerMembers.length) return "";
  const objective = goal.line || goal.title || "the assigned task";

  if (pattern === "maker_breaker") {
    const maker =
      workerMembers.find((m) => /maker|builder/i.test(m.role)) ||
      workerMembers[0];
    const others = workerMembers
      .filter((m) => m.name !== maker.name)
      .map((m) => `${m.name} (${m.role})`)
      .join(", ");
    return `@${maker.name} Kickoff: ${objective}. Implement your first pass cleanly with tests, then directly hand off to ${others || "your teammates"} using an @mention and ask specific questions to probe edge cases.`;
  }

  if (pattern === "review_panel") {
    const reviewers = workerMembers.filter((m) => !/synth|verifier/i.test(m.role));
    const starters = reviewers.length ? reviewers : workerMembers;
    const handles = starters.map((m) => `@${m.name}`).join(" ");
    const synth = workerMembers.find((m) => /synth|verifier/i.test(m.role));
    const synthNote = synth
      ? ` Cross-examine each other directly via @mentions, then tag @${synth.name} to synthesize and sign off.`
      : " Cross-examine each other via @mentions and sign off when verified.";
    return `${handles} Kickoff review: ${objective}. Inspect read-only, post concrete file:line findings, and end Round 1 with at least one pointed question to a peer.${synthNote}`;
  }

  if (pattern === "full_swarm") {
    const builders = workerMembers.filter((m) => m.mode === "write");
    const starters = builders.length ? builders : [workerMembers[0]];
    const handles = starters.map((m) => `@${m.name}`).join(" ");
    const reviewers = workerMembers
      .filter((m) => !starters.some((s) => s.name === m.name))
      .map((m) => `${m.name} (${m.role})`)
      .join(", ");
    return `${handles} Kickoff parallel build: ${objective}. Negotiate shared interfaces directly on the board via @mentions as you build, and loop in ${reviewers || "reviewers"} once ready for verification.`;
  }

  const first = workerMembers[0];
  return `@${first.name} Kickoff: ${objective}. Execute cleanly, share concrete evidence on the board, and conclude when verified.`;
}

function hasStopSignal(message) {
  // Post #1 is always the kickoff brief and must never auto-complete the swarm.
  if (Number(message?.seq) === 1) return false;
  const tags = Array.isArray(message?.tags) ? message.tags : [];
  if (tags.includes("brief") || tags.includes("alert") || tags.includes("failover")) {
    return false;
  }
  const directive = extractStopDirective(message?.text || "", tags);
  return directive.stop;
}

function canAuthorizeStop(state, agentName) {
  if (agentName === "coordinator") return true;
  if (agentName === "system") return false;
  const member = state.members?.[agentName];
  if (!member) return false;
  if (STOP_ROLE_RE.test(String(member.role || ""))) return true;

  // In single-worker or builder-only swarms (e.g. `focused`), allow the builder to close.
  const aliveGatekeepers = Object.values(state.members || {}).filter(
    (m) =>
      m.name !== "coordinator" &&
      !m.killed &&
      m.provider !== "human" &&
      STOP_ROLE_RE.test(String(m.role || "")),
  );
  return aliveGatekeepers.length === 0;
}

function stripUrlsAndInlineCode(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/\b(?:https?|file):\/\/[^\s)>\]"']+/gi, " ");
}

function stripFencedCode(text) {
  return String(text || "").replace(/```[\s\S]*?```/g, "\n");
}

function extractTargetMentionsInText(text, targetNames) {
  if (!text || !targetNames.length) return [];
  const { mentions } = extractMentions(text, targetNames, []);
  return mentions;
}

function splitIntoQuestionClauses(line) {
  // Mask inline code spans and URLs with same-length spaces so character indices stay aligned
  // with the original line when splitting on real '?' or inter-peer boundaries.
  const masked = String(line || "")
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length))
    .replace(/\b(?:https?|file):\/\/[^\s)>\]"']+/gi, (m) => " ".repeat(m.length));

  // 1. Split right after any real '?' followed by whitespace (e.g. "@a Q1? @b Q2?").
  const qSplits = [];
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "?") {
      let end = i + 1;
      while (end < masked.length && /["')\]*_]/.test(masked[end])) end++;
      if (end < masked.length && /\s/.test(masked[end])) {
        const piece = line.slice(start, end).trim();
        if (piece) qSplits.push(piece);
        while (end < masked.length && /\s/.test(masked[end])) end++;
        start = end;
        i = end - 1;
      }
    }
  }
  if (start < line.length) {
    const tail = line.slice(start).trim();
    if (tail) qSplits.push(tail);
  }

  // 2. Further split non-question lead-ins followed by a newly addressed @peer question on
  //    the same line (e.g. "Agreed with @peerA on #3. @peerB can you test?").
  const clauses = [];
  for (const seg of qSplits) {
    const parts = seg
      .split(/(?<=[.;!])\s+(?=(?:[*_]{1,2})?`?@[\w-]+)/)
      .map((p) => p.trim())
      .filter(Boolean);
    clauses.push(...parts);
  }
  return clauses;
}

function extractQuestionsFromMessage(message, state) {
  if (!message || message.agent === "system" || !message.text) return [];
  const targets = (message.mentions || []).filter(
    (name) => name !== message.agent && name !== "coordinator" && state.members?.[name],
  );
  if (targets.length === 0) return [];

  const perTarget = new Map();
  const unattributed = [];
  let currentAddressees = [];

  const rawLines = stripFencedCode(message.text).split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) {
      // Blank line ends a peer-addressed continuation block.
      currentAddressees = [];
      continue;
    }
    const lineMentions = extractTargetMentionsInText(line, targets);
    if (/^#{1,6}\s+/.test(line) && lineMentions.length === 0) {
      currentAddressees = [];
    }

    const clauses = splitIntoQuestionClauses(line);
    let lineActiveAddressees = currentAddressees;

    for (const clause of clauses) {
      const clauseMentions = extractTargetMentionsInText(clause, targets);
      if (clauseMentions.length > 0) {
        lineActiveAddressees = clauseMentions;
        currentAddressees = clauseMentions;
      }
      if (!stripUrlsAndInlineCode(clause).includes("?")) {
        continue;
      }
      const owners = clauseMentions.length > 0 ? clauseMentions : lineActiveAddressees;
      if (owners.length > 0) {
        for (const to of owners) {
          let bucket = perTarget.get(to);
          if (!bucket) {
            bucket = [];
            perTarget.set(to, bucket);
          }
          if (!bucket.includes(clause)) {
            bucket.push(clause);
          }
        }
      } else if (!unattributed.includes(clause)) {
        unattributed.push(clause);
      }
    }
  }

  // Fallback for general/unattributed questions when no peer received explicit attribution
  // (or when only one peer was mentioned in the entire post).
  if (unattributed.length > 0 && (perTarget.size === 0 || targets.length === 1)) {
    for (const to of targets) {
      let bucket = perTarget.get(to);
      if (!bucket) {
        bucket = [];
        perTarget.set(to, bucket);
      }
      for (const q of unattributed) {
        if (!bucket.includes(q)) bucket.push(q);
      }
    }
  }

  const createdAt = message.time || nowIso();
  const results = [];
  for (const to of targets) {
    const clauses = perTarget.get(to);
    if (!clauses || clauses.length === 0) continue;
    const snippet = clauses.slice(0, 2).join(" | ").slice(0, 220);
    results.push({
      id: `q-${message.seq}-${to}`,
      seq: message.seq,
      from: message.agent,
      to,
      snippet,
      created_at: createdAt,
      answered: false,
      answered_seq: null,
    });
  }
  return results;
}

function renderBoardPost(msg) {
  return `[#${msg.seq}] @${msg.agent} (#${msg.channel || "main"}) ${msg.time || ""}\n${msg.text}`;
}

function encodeBoardPost(message, text = message.text) {
  return [message.seq, message.agent, message.channel || "main", text];
}

function formatBoundedFeed(messages, maxChars = MAX_PROMPT_FEED_CHARS, { preserveFirst = false } = {}) {
  if (!messages.length) {
    return "(No new unread messages since your last turn.)";
  }
  const rendered = messages.map(renderBoardPost);
  const full = rendered.join("\n\n");
  if (full.length <= maxChars) return full;

  let headBlock = "";
  let startIdx = 0;
  let remainingChars = maxChars;
  if (preserveFirst && rendered.length > 1) {
    const headCap = Math.min(4_000, Math.floor(maxChars * 0.3));
    const first = rendered[0];
    headBlock = first.length > headCap
      ? `${first.slice(0, headCap - 80)}\n[... truncated #${messages[0].seq} ...]`
      : first;
    remainingChars = Math.max(4_000, maxChars - headBlock.length - 120);
    startIdx = 1;
  }

  // Keep the most recent messages in full and summarize/elide older ones so total stays bounded.
  const kept = [];
  let used = 0;
  for (let i = rendered.length - 1; i >= startIdx; i--) {
    const chunk = rendered[i];
    if (used + chunk.length + 2 <= remainingChars || kept.length === 0) {
      const capped = chunk.length > remainingChars
        ? `${chunk.slice(0, remainingChars - 120)}\n[... truncated #${messages[i].seq} ...]`
        : chunk;
      kept.unshift(capped);
      used += capped.length + 2;
    } else {
      const elidedCount = i - startIdx + 1;
      const seqRange = `#${messages[startIdx].seq}–#${messages[i].seq}`;
      kept.unshift(
        `(${elidedCount} earlier unread post(s) ${seqRange} elided for context budget; run \`node src/cli.mjs read\` if you need their full text.)`,
      );
      break;
    }
  }
  if (headBlock) {
    kept.unshift(headBlock);
  }
  return kept.join("\n\n");
}

function compactBoardFeed(messages, preserveFirst, budget, sizeOf = (record) => JSON.stringify(record).length) {
  const clip = (message, limit) => {
    const record = encodeBoardPost(message);
    if (sizeOf(record) <= limit) return record;
    const textLimit = Math.max(0, Math.floor((limit - sizeOf(encodeBoardPost(message, "")) - 30) / 12));
    return encodeBoardPost(message, `${String(message.text).slice(0, textLimit)} [truncated]`);
  };
  const first = preserveFirst && messages.length > 1 ? clip(messages[0], Math.floor(budget / 4)) : null;
  const recent = [];
  let remaining = budget - (first ? sizeOf(first) + 1 : 0);
  for (let index = messages.length - 1; index >= (first ? 1 : 0); index--) {
    const record = recent.length ? encodeBoardPost(messages[index]) : clip(messages[index], remaining - 1);
    const size = sizeOf(record) + 1;
    if (size > remaining) break;
    remaining -= size;
    recent.unshift(record);
  }
  const posts = first ? [first, ...recent] : recent;
  return { posts, omitted: messages.length - posts.length };
}

function fitPhaseFeed(batch, member, budget, sizeOf) {
  const posts = [];
  batch.delivered = [];
  batch.offsets = { ...member.phase_post_offsets };
  for (const message of batch.messages) {
    const { seq } = message;
    const offset = batch.offsets[seq] ?? 0;
    const prefix = offset ? "[continued] " : "";
    const remainder = { ...message, text: prefix + message.text.slice(offset) };
    const size = sizeOf(remainder);
    if (size <= budget) {
      posts.push(remainder);
      batch.delivered.push(seq);
      delete batch.offsets[seq];
      budget -= size;
      continue;
    }
    batch.has_more = true;
    if (posts.length) break;

    // A single post can exceed a whole packet. Resume its text after a successful turn.
    let start = offset;
    let end = message.text.length;
    const fragment = (limit) => ({
      ...message, text: `${prefix}${message.text.slice(offset, limit)} [continues]`,
    });
    while (start + 1 < end) {
      const middle = Math.floor((start + end) / 2);
      if (sizeOf(fragment(middle)) <= budget) start = middle;
      else end = middle;
    }
    if (/[\udc00-\udfff]/.test(message.text[start])) start--;
    if (start <= offset) throw new EngineError("Post metadata exceeds the worker prompt budget.", 400);
    posts.push(fragment(start));
    batch.offsets[seq] = start;
    break;
  }
  return posts;
}

export class SwarmEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.setMaxListeners(100);
    this.homeDir = options.homeDir || defaultHome();
    this.store = options.store || new SwarmStore(this.homeDir);
    this.turnTimeoutMs = options.turnTimeoutMs ?? 900_000;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? 240_000;
    this._runProviderTurn = options.runProviderTurn || runProviderTurn;
    this._probeProviders = options.probeProviders || probeProviders;

    /** @type {Map<string, Array<{ name: string, triggeredBySeq: number }>>} */
    this._queues = new Map();
    /** @type {Map<string, { controller: AbortController, swarmId: string, name: string, startedAt: number, aborted: boolean }>} */
    this._activeRuns = new Map();
    /** @type {Map<string, Set<string>>} */
    this._pendingRequeue = new Map();
    /** @type {Map<string, number>} */
    this._lastActivityWrite = new Map();
    /** @type {Map<string, { status: string, code: string, message: string, fix_command: string, updated_at: string }>} */
    this._providerHealth = new Map();
    /** @type {Map<string, number>} */
    this._autoFailoverCounts = new Map();
    /** @type {Map<string, number>} */
    this._memberWakeSeq = new Map();
    /** @type {Map<string, { timer: NodeJS.Timeout, swarmId: string, name: string, triggeredBySeq: number }>} */
    this._debouncedWakes = new Map();
    this._evaluatingBakeoffs = new Set();
    this._isDaemonOwner = Boolean(options.isDaemonOwner);
    this._reconcileOrphans = options.reconcileOrphans !== false;

    if (this._canSafelyReconcileOrphans()) {
      try {
        this.reconcileOrphanedWorkers(null, { reason: "engine_startup" });
      } catch {
        // Non-fatal if homeDir is not initialized yet
      }
    }
  }

  _canSafelyReconcileOrphans() {
    if (!this._reconcileOrphans) return false;
    if (this._isDaemonOwner) return true;
    const daemon = readDaemonInfo(this.homeDir);
    if (daemon && isPidAlive(daemon.pid)) {
      // Another live daemon owns active child runs in this homeDir; avoid clobbering disk state.
      return false;
    }
    return true;
  }

  /**
   * Detect persisted members stuck in status="working" with no active runtime handle in this engine
   * (e.g. after a daemon crash/restart or dropped process) and cleanly transition them to waiting
   * (or paused if the swarm is paused) so swarms never freeze forever.
   */
  reconcileOrphanedWorkers(swarmId = null, { force = false, reason = "daemon_restart" } = {}) {
    if (!force && !this._canSafelyReconcileOrphans()) {
      return { recovered: [] };
    }

    const targetIds = swarmId
      ? [swarmId]
      : this.store.listSwarms().map((entry) => entry.id);

    const recovered = [];
    for (const id of targetIds) {
      let state;
      try {
        state = this.store.loadMembers(id);
      } catch {
        continue;
      }
      if (!state) continue;

      const orphanedNames = Object.values(state.members || {})
        .filter(
          (m) =>
            m &&
            m.name !== "coordinator" &&
            m.provider !== "human" &&
            !m.killed &&
            m.status === "working" &&
            !this._activeRuns.has(`${id}:${m.name}`),
        )
        .map((m) => m.name);

      if (orphanedNames.length === 0) continue;

      const recoveredNames = [];
      const interruptedAt = nowIso();
      const updated = this._updateState(id, (s) => {
        for (const name of orphanedNames) {
          const m = s.members?.[name];
          if (!m || m.killed || m.status !== "working") continue;
          if (this._activeRuns.has(`${id}:${name}`)) continue;
          m.status = s.paused ? "paused" : "waiting";
          m.activity = "";
          m.interrupted_reason = reason;
          m.interrupted_at = interruptedAt;
          recoveredNames.push(name);
        }
        if (
          recoveredNames.length > 0 &&
          s.status === "running" &&
          !s.paused &&
          this._isSwarmIdle(id)
        ) {
          const anyStillWorking = Object.values(s.members || {}).some(
            (m) => m && m.name !== "coordinator" && !m.killed && m.status === "working",
          );
          if (!anyStillWorking) {
            s.status = "idle";
          }
        }
      });

      if (recoveredNames.length === 0) continue;

      this.store.appendEvent(id, {
        ts: interruptedAt,
        type: "worker_recovered",
        member: recoveredNames.length === 1 ? recoveredNames[0] : "system",
        summary: `Recovered ${recoveredNames.length} orphaned worker(s) from stale working state -> ${updated.paused ? "paused" : "waiting"}: ${recoveredNames.join(", ")}`,
        detail: `Reason: ${reason}. No active worker handle attached after restart/hydration.`,
      });
      this._emitUpdate(id, "status", {
        status: updated.status,
        reason: "worker_recovered",
        recovered: recoveredNames,
        state: updated,
      });
      recovered.push({ swarmId: id, members: recoveredNames });
    }

    return { recovered };
  }

  _hydrateSwarmState(swarmId) {
    const state = this.store.loadMembers(swarmId);
    if (!state) return null;
    if (this._canSafelyReconcileOrphans()) {
      const hasOrphan = Object.values(state.members || {}).some(
        (m) =>
          m &&
          m.name !== "coordinator" &&
          m.provider !== "human" &&
          !m.killed &&
          m.status === "working" &&
          !this._activeRuns.has(`${swarmId}:${m.name}`),
      );
      if (hasOrphan) {
        this.reconcileOrphanedWorkers(swarmId, { reason: "hydration_recovery" });
        return this.store.loadMembers(swarmId);
      }
    }
    return state;
  }

  _readProviderSettings() {
    try {
      return { configured: readProviderConfig(this.homeDir), config_error: null };
    } catch (err) {
      if (!(err instanceof ProviderConfigError)) throw err;
      return { configured: [], config_error: err.message };
    }
  }

  getProviderSettings() {
    const settings = this._readProviderSettings();
    return { ...settings, ...this._getProviderMeta(settings.configured) };
  }

  updateProviderSettings(id, data, { remove = false } = {}) {
    updateProviderConfig(this.homeDir, id, data, { remove });
    this._providerHealth.delete(id);
    return this.getProviderSettings();
  }

  async testProviderSettings(id) {
    const entry = readProviderConfig(this.homeDir).find((candidate) => candidate.id === id);
    if (!entry) throw new ProviderConfigError("Configured provider not found.", 404);
    return testConfiguredProvider(entry);
  }

  _getProviderMeta(configured) {
    const rawProviders = this._probeProviders({ configured });
    const providers = {};
    for (const [name, info] of Object.entries(rawProviders || {})) {
      const health = this._providerHealth.get(name);
      const entry = configured.find(({ id }) => id === name);
      const chatOnly = info?.type === "openai" || entry?.type === "openai";
      const writeCli = !chatOnly && (entry?.type !== "cli" || entry.mode === "write");
      providers[name] = {
        ...info,
        capabilities: { chat_only: chatOnly, write_cli: writeCli, worktree: !chatOnly, bakeoff_eligible: writeCli,
          failover_eligible: !entry && isFailoverProvider(name), mcp_profiles: ["claude", "codex"].includes(name) },
        health: health?.status || (info?.available ? "ok" : "unavailable"),
        health_code: health?.code || (info?.available ? "none" : info?.type === "openai" ? "auth_expired" : "cli_missing"),
        health_message: health?.message || "",
        fix_command: health?.fix_command || PROVIDER_FIX_COMMANDS[name] || "",
        health_updated_at: health?.updated_at || null,
      };
    }
    return {
      providers,
      worker_mcp_profiles: listWorkerMcpProfiles(this.homeDir),
      catalog: [...PROVIDER_CATALOG, ...configuredCatalog(configured)],
    };
  }

  getMeta() {
    const { configured, config_error } = this._readProviderSettings();
    return {
      ...this._getProviderMeta(configured),
      config_error,
      patterns: listPatterns(),
      homeDir: this.homeDir,
      active_alerts: this.getActiveAlerts(),
    };
  }

  listSwarms() {
    if (this._canSafelyReconcileOrphans()) {
      try {
        this.reconcileOrphanedWorkers(null, { reason: "hydration_recovery" });
      } catch {
        // Ignore reconciliation errors during listing
      }
    }
    return this.store.listSwarms().map((entry) => ({ ...entry, idle: this._isSwarmIdle(entry.id) }));
  }

  getActiveAlerts(swarmId = null) {
    if (swarmId) {
      const state = this.store.loadMembers(swarmId);
      if (!state) return [];
      return (state.alerts || []).filter((a) => !a.acknowledged);
    }
    const all = [];
    for (const entry of this.store.listSwarms()) {
      if (!entry.alert_count) continue;
      const state = this.store.loadMembers(entry.id);
      if (!state) continue;
      for (const alert of state.alerts || []) {
        if (!alert.acknowledged) {
          all.push({ ...alert, swarm_id: state.id, swarm_title: state.title });
        }
      }
    }
    return all.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  }

  getSnapshot(swarmId, { since = 0, limit = 2000, tail = true, channel = null, includeGraph = true } = {}) {
    const state = this._hydrateSwarmState(swarmId);
    if (!state) return null;
    const board = this.store.readBoard(swarmId, {
      since,
      channel,
      limit,
      tail: since === 0 && tail,
      includePagination: true,
    });
    const events = this.store.readEvents(swarmId, { limit: 200 });
    let graph = null;
    if (includeGraph) {
      const graphMessages =
        since === 0 && channel === null && !board.has_more
          ? board.messages
          : this.store.readBoard(swarmId, { since: 0, limit: 2000, tail: true }).messages;
      graph = computeGraph(state, graphMessages);
    }
    const providerTotals = computeProviderTotals(state);
    const provider_alerts = (state.alerts || []).filter((a) => !a.acknowledged);
    let bakeoff_report = null;
    let blind_aliases = null;
    if (state.bakeoff) {
      try {
        const manifest = this._bakeoffManifest(swarmId);
        blind_aliases = bakeoffBlindAliases(manifest);
        bakeoff_report = bakeoffReport(this.homeDir, manifest, { summary: true, anonymized: state.phase === "sealed" });
      } catch { /* Report is unavailable. */ }
    }
    const cursor = typeof board.cursor === "number"
      ? board.cursor
      : board.messages.length > 0
        ? board.messages[board.messages.length - 1].seq
        : since;
    return {
      state,
      messages: board.messages,
      idle: this._isSwarmIdle(swarmId),
      queue_length: (this._queues.get(swarmId) || []).length,
      bakeoff_report,
      ...(blind_aliases && { blind_aliases }),
      head: board.head,
      cursor,
      has_more: Boolean(board.has_more),
      ...(graph ? { graph } : {}),
      events,
      providerTotals,
      provider_alerts,
    };
  }

  getDeltaSnapshot(swarmId, { since = 0, limit = 200, channel = null } = {}) {
    const state = this._hydrateSwarmState(swarmId);
    if (!state) return null;
    const board = this.store.readBoard(swarmId, {
      since,
      channel,
      limit,
      tail: false,
      includePagination: true,
    });
    const providerTotals = computeProviderTotals(state);
    const provider_alerts = (state.alerts || []).filter((a) => !a.acknowledged);
    const active_members = Object.values(state.members || {})
      .filter((m) => m.name !== "coordinator" && m.provider !== "human" && !m.killed)
      .map((m) => ({
        name: m.name,
        provider: m.provider,
        model: m.model,
        status: m.status,
        activity: m.activity || "",
        board_turns: Number(m.board_turns ?? m.turns) || 0,
        errors: Number(m.errors) || 0,
      }));
    const cursor = typeof board.cursor === "number"
      ? board.cursor
      : board.messages.length > 0
        ? board.messages[board.messages.length - 1].seq
        : since;
    return {
      swarm_id: state.id,
      status: state.status,
      paused: Boolean(state.paused),
      max_rounds: state.max_rounds,
      post_count: state.post_count,
      ...(state.closed_by ? { closed_by: state.closed_by, closed_seq: state.closed_seq } : {}),
      head: board.head,
      cursor,
      has_more: Boolean(board.has_more),
      open_questions_count: (state.open_questions || []).filter((q) => !q.answered).length,
      active_members,
      messages: board.messages,
      providerTotals,
      provider_alerts,
    };
  }

  getRaw(swarmId) {
    const state = this._hydrateSwarmState(swarmId);
    if (!state) return null;
    const board = this.store.readBoard(swarmId, { since: 0, limit: 5000, tail: true });
    const events = this.store.readEvents(swarmId, { limit: 2000 });
    return {
      members: state,
      board: board.messages,
      events,
    };
  }

  createSwarm(opts = {}, bakeoff = null) {
    const key = opts.idempotency_key;
    if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 256)) {
      throw new EngineError("idempotency_key must be a nonempty string of up to 256 characters.");
    }
    if (key) {
      for (const { id } of this.store.listSwarms()) {
        const existing = this.store.loadMembers(id);
        if (existing?.create_idempotency_key === key) {
          if (Boolean(existing.bakeoff) !== Boolean(bakeoff)) throw new EngineError("Creation key already used.", 409);
          return existing;
        }
      }
    }
    const repoCwd = path.resolve(String(opts.cwd || process.cwd()));
    const useMock = Boolean(opts.useMock || opts.use_mock);
    const taskText = String(
      opts.task ||
        (typeof opts.goal === "string"
          ? opts.goal
          : opts.goal?.line || opts.goal?.title) ||
        opts.title ||
        "",
    ).trim();

    let patternId = opts.pattern;
    let rec = null;
    if (!patternId || !PATTERNS[patternId]) {
      if (Array.isArray(opts.members) && opts.members.length > 0) {
        patternId = "custom";
      } else {
        rec = recommendPattern(taskText, { useMock });
        patternId = rec.pattern;
      }
    }

    const patternMeta = PATTERNS[patternId] || PATTERNS.focused;
    const title = String(
      opts.title ||
        (typeof opts.goal === "object" && opts.goal?.title) ||
        (taskText ? taskText.slice(0, 72) : `${patternMeta.name} Swarm`),
    ).trim();
    const goal = normalizeGoal(opts.goal, title, taskText);

    const swarmId =
      opts.id || (key ? `sw-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 32)}`
        : `sw-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`);
    safePathSegment(swarmId);
    if (this.store.loadMembers(swarmId)) throw new EngineError(`Swarm "${swarmId}" already exists.`, 409);

    let rawMembers = [];
    if (Array.isArray(opts.members) && opts.members.length > 0) {
      rawMembers = opts.members;
    } else if (
      opts.members &&
      typeof opts.members === "object" &&
      !Array.isArray(opts.members) &&
      Object.keys(opts.members).length > 0
    ) {
      rawMembers = Object.entries(opts.members).map(([name, m]) => ({
        name,
        ...m,
      }));
    } else if (rec) {
      rawMembers = rec.members;
    } else {
      rawMembers = getPatternMembers(patternId, { task: taskText, useMock });
    }

    const membersMap = {
      coordinator: makeCoordinatorMember(repoCwd),
    };
    const workerNames = [];
    const fallbackWarnings = [];
    const { configured } = this._readProviderSettings();
    const names = new Set(["coordinator"]);
    const specs = rawMembers.map((spec) => normalizeMemberSpec(spec, { repoCwd, useMock, homeDir: this.homeDir, configured, bakeoff,
      defaultMcp: opts.allow_mcp }))
      .filter(({ name }) => name !== "coordinator");
    for (const { name } of specs) {
      if (names.has(name.toLowerCase())) throw new EngineError(`Duplicate member name "${name}".`);
      names.add(name.toLowerCase());
      workerNames.push(name);
    }
    if (bakeoff && !specs.length) throw new EngineError("A bake-off requires at least one contestant.");

    const maxRounds = Math.max(
      1,
      Number(opts.max_rounds ?? rec?.max_rounds ?? patternMeta.max_rounds ?? 12),
    );
    const maxConcurrent = Math.max(
      1,
      Number(
        opts.max_concurrent ??
          rec?.max_concurrent ??
          patternMeta.max_concurrent ??
          3,
      ),
    );
    const failoverPolicy = opts.failover_policy === "pause" || (bakeoff && opts.failover_policy !== "auto") ? "pause" : "auto";
    const turnTimeoutMs = Number(opts.turn_timeout_ms) > 0 ? Number(opts.turn_timeout_ms) : null;
    const inactivityTimeoutMs =
      Number(opts.inactivity_timeout_ms) > 0 ? Number(opts.inactivity_timeout_ms) : null;
    const budgetTokens = Number(opts.budget_tokens) > 0 ? Math.floor(Number(opts.budget_tokens)) : null;
    const synthesizerDebounceMs =
      opts.synthesizer_debounce_ms !== undefined && opts.synthesizer_debounce_ms !== null
        ? Math.max(0, Math.min(60_000, Math.floor(Number(opts.synthesizer_debounce_ms) || 0)))
        : null;

    const threads =
      Array.isArray(opts.threads) && opts.threads.length > 0
        ? opts.threads
        : [
            {
              id: "t-main",
              title: goal.title,
              goal: goal.line || title,
              members: workerNames,
            },
          ];

    let replayed = false;
    const state = withSwarmLockSync(this.homeDir, swarmId, () => {
      const existing = this.store.loadMembers(swarmId);
      if (existing) {
        if (key && existing.create_idempotency_key === key && Boolean(existing.bakeoff) === Boolean(bakeoff)) {
          replayed = true;
          return existing;
        }
        throw new EngineError(`Swarm "${swarmId}" already exists.`, 409);
      }
      const created = [];
      try {
        for (const spec of specs) {
          const { member, fallbackReason } = prepareMember(spec, { swarmId, homeDir: this.homeDir, bakeoff,
            onCreated: (attempt) => created.push(attempt) });
          membersMap[member.name] = member;
          if (fallbackReason) fallbackWarnings.push({ member: member.name, reason: fallbackReason });
        }
        if (bakeoff) {
          const manifest = readAttemptManifest(this.homeDir, swarmId);
          const ids = new Set(specs.map(({ name }) => membersMap[name].attempt_id));
          if (manifest.attempts.some(({ attempt_id }) => !ids.has(attempt_id))) {
            throw new EngineError("The bake-off ID already has registered worktrees.", 409);
          }
          bakeoff.blind_order = manifest.attempts.map(({ attempt_id }) => attempt_id).sort();
          for (const attempt of manifest.attempts) recordLineage(attempt, membersMap[attempt.member]);
          manifest.bakeoff = bakeoff;
          saveAttemptManifest(this.homeDir, manifest);
        }
        return this.store.createSwarm({
          id: swarmId,
          title,
          goal,
          pattern: patternId,
          cwd: repoCwd,
          status: opts.auto_start === false ? "idle" : "running",
          phase: opts.sealed === true || bakeoff ? "sealed" : undefined,
          bakeoff: Boolean(bakeoff),
          base_sha: bakeoff?.base_sha,
          bakeoff_evidence_fingerprint: bakeoff ? evidenceFingerprint(bakeoff.evidence) : undefined,
          create_idempotency_key: key,
          max_rounds: maxRounds,
          max_concurrent: maxConcurrent,
          failover_policy: failoverPolicy,
          turn_timeout_ms: turnTimeoutMs,
          inactivity_timeout_ms: inactivityTimeoutMs,
          budget_tokens: budgetTokens,
          compact_packets: (opts.compact_packets ?? opts.compact_packet) !== false,
          synthesizer_debounce_ms: synthesizerDebounceMs,
          threads,
          members: membersMap,
        });
      } catch (error) {
        rollbackWorktrees(this.homeDir, swarmId, created);
        throw error;
      }
    });
    if (replayed) return state;

    this.store.appendEvent(state.id, {
      ts: nowIso(),
      type: "swarm_created",
      member: "coordinator",
      summary: `Created "${state.title}" (${patternId}) with ${workerNames.length} worker(s)`,
      detail: workerNames.join(", "),
    });

    for (const warn of fallbackWarnings) {
      this.store.appendEvent(state.id, {
        ts: nowIso(),
        type: "worktree_fallback",
        member: warn.member,
        summary: `${warn.member}: ${warn.reason}`,
        detail: warn.reason,
      });
    }

    this._emitUpdate(state.id, "status", {
      status: state.status,
      state,
    });

    const autoStart = opts.auto_start !== false;
    const workerList = workerNames.map((n) => state.members[n]);
    if (autoStart && workerList.length > 0) {
      const kickoffText =
        typeof opts.initial_brief === "string" && opts.initial_brief.trim()
          ? opts.initial_brief.trim()
          : state.phase === "sealed" ? `@all Kickoff: ${goal.line || goal.title}. Work independently before reveal.`
            : buildDefaultKickoff(patternId, goal, workerList);
      if (kickoffText) {
        this.postMessage(state.id, {
          agent: "coordinator",
          text: kickoffText,
          channel: "main",
          tags: ["brief"],
        });
      }
    }

    return this.store.loadMembers(state.id);
  }

  createBakeoff(opts = {}) {
    const cwd = path.resolve(String(opts.cwd || process.cwd()));
    if (!isGitRepo(cwd)) throw new EngineError("A bake-off requires a Git repository.");
    let repoCwd;
    let snapshot;
    let baseSha;
    try {
      repoCwd = realpathSync.native(gitOutput(cwd, ["rev-parse", "--show-toplevel"]).trim());
      snapshot = snapshotRepoState(repoCwd);
      baseSha = resolveBaseSha(repoCwd, opts.base_sha);
    } catch (error) {
      throw new EngineError(error.message, 400);
    }
    if (snapshot.status) throw new EngineError("A bake-off requires a clean main checkout.", 409);
    if (baseSha !== snapshot.head) throw new EngineError("The bake-off base must be the main checkout's current HEAD.", 409);
    let evidence;
    try {
      evidence = normalizeEvidence(opts);
      evidenceFiles(repoCwd, baseSha, evidence);
    } catch (error) {
      throw new EngineError(error.message);
    }
    return this.createSwarm({ ...opts, cwd: repoCwd }, { base_sha: baseSha, repo_cwd: repoCwd, snapshot, evidence });
  }

  _bakeoffManifest(swarmId) {
    const state = this._requireSwarm(swarmId);
    const manifest = readAttemptManifest(this.homeDir, swarmId);
    const { bakeoff } = manifest;
    if (!state.bakeoff || !bakeoff) throw new EngineError(`Bake-off "${swarmId}" not found.`, 404);
    try {
      if (!path.isAbsolute(bakeoff.repo_cwd) || path.relative(state.cwd, bakeoff.repo_cwd) ||
          path.relative(state.cwd, realpathSync.native(bakeoff.repo_cwd)) ||
          !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(bakeoff.base_sha) || bakeoff.base_sha !== state.base_sha ||
          bakeoff.snapshot?.head !== state.base_sha || bakeoff.snapshot?.status !== "") {
        throw new Error("Bake-off repository or base differs from the registered swarm.");
      }
      bakeoff.evidence = normalizeEvidence(bakeoff.evidence);
      if (state.bakeoff_evidence_fingerprint && evidenceFingerprint(bakeoff.evidence) !== state.bakeoff_evidence_fingerprint) {
        throw new Error("Bake-off evidence settings differ from the registered swarm.");
      }
      const workers = Object.values(state.members).filter(({ provider }) => provider !== "human");
      if (manifest.attempts.length !== workers.length || new Set(manifest.attempts.map(({ member }) => member)).size !== workers.length) {
        throw new Error("Bake-off candidate list differs from the registered swarm.");
      }
      const seenTokens = new Set();
      for (const attempt of manifest.attempts) {
        const member = Object.hasOwn(state.members, attempt.member) && state.members[attempt.member];
        if (!member || member.attempt_id !== attempt.attempt_id || path.relative(attempt.repo_cwd, state.cwd) ||
            attempt.base_sha !== state.base_sha || path.relative(member.worktree, attempt.path)) {
          throw new Error("Bake-off attempt differs from the registered candidate.");
        }
        const token = blindToken(swarmId, attempt);
        if (!/^blind_[a-z0-9_-]{8,}$/i.test(token) || seenTokens.has(token)) {
          throw new Error("Bake-off blind tokens are malformed or duplicated.");
        }
        seenTokens.add(token);
        attempt.blind_token = token;
        recordLineage(attempt, member);
      }
      if (Array.isArray(manifest.bakeoff.blind_order)) {
        const validIds = new Set(manifest.attempts.map(({ attempt_id }) => attempt_id));
        const order = manifest.bakeoff.blind_order;
        if (order.length !== validIds.size || new Set(order).size !== validIds.size || order.some((id) => !validIds.has(id))) {
          throw new Error("Bake-off blind_order is corrupted.");
        }
      }
    } catch (error) {
      throw new EngineError(error.message, 409);
    }
    return manifest;
  }

  async _withIdleBakeoff(swarmId, action) {
    return withSwarmLock(this.homeDir, safePathSegment(swarmId), async () => {
      const manifest = this._bakeoffManifest(swarmId);
      const state = this._requireSwarm(swarmId);
      if (!this._isSwarmIdle(swarmId) || Object.values(state.members).some(({ status }) => status === "working") ||
          this._evaluatingBakeoffs.has(swarmId) || manifest.bakeoff.applied_attempt_id) {
        throw new EngineError("Bake-off evidence requires idle contestants and an unapplied tournament.", 409);
      }
      this._evaluatingBakeoffs.add(swarmId);
      try { return await action(manifest); } finally { this._evaluatingBakeoffs.delete(swarmId); }
    });
  }

  async evaluateBakeoff(swarmId, options = {}) {
    return this._withIdleBakeoff(swarmId, async (manifest) => {
      const { bakeoff, attempts } = manifest;
      if (attempts.some((attempt) => attempt.cleaned_up_at)) throw new EngineError("A candidate worktree has been collected.", 409);
      const evidence = { ...bakeoff.evidence };
      let frozen;
      try {
        for (const [name, value] of Object.entries(normalizeEvidence(options))) {
          if (value === undefined) continue;
          evidence[name] = name === "frozenTestPaths" ? [...new Set([...(evidence.frozenTestPaths ?? []), ...value])] : value;
        }
        frozen = evidenceFiles(bakeoff.repo_cwd, bakeoff.base_sha, evidence);
      } catch (error) {
        throw new EngineError(error.message);
      }
      bakeoff.tripwire_clean = false;
      bakeoff.evidence = evidence;
      for (const attempt of attempts) {
        attempt.check_result = null;
        attempt.patch_path = null;
      }
      saveAttemptManifest(this.homeDir, manifest);
      this._updateState(swarmId, (state) => { state.bakeoff_evidence_fingerprint = evidenceFingerprint(evidence); });
      for (const [index, attempt] of attempts.entries()) {
        attempts[index] = await evaluateInReplay(this.homeDir, swarmId, bakeoff, attempt, evidence, frozen);
        saveAttemptManifest(this.homeDir, manifest);
      }
      bakeoff.tripwire_clean = attempts.every((attempt) => attempt.check_result.tripwire_clean);
      saveAttemptManifest(this.homeDir, manifest);
      return bakeoffReport(this.homeDir, manifest);
    });
  }

  getBakeoffReport(swarmId, options) {
    return bakeoffReport(this.homeDir, this._bakeoffManifest(swarmId), options);
  }

  getBakeoffBoardReport(swarmId, options) {
    const manifest = this._bakeoffManifest(swarmId);
    return {
      ...bakeoffReport(this.homeDir, manifest, options),
      checkout: gitOutput(manifest.bakeoff.repo_cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    };
  }

  async applyBakeoffWinner(swarmId, selector) {
    const { attempt_id, blind_token, expected_checkout } = typeof selector === "string" ? { attempt_id: selector } : selector ?? {};
    if ((attempt_id !== undefined && blind_token !== undefined) ||
        typeof (attempt_id ?? blind_token) !== "string" || !(attempt_id ?? blind_token).trim()) {
      throw new EngineError("Supply one nonempty attempt_id or blind_token.");
    }
    if (expected_checkout !== undefined && (typeof expected_checkout !== "string" || !expected_checkout)) {
      throw new EngineError("Expected checkout must be a nonempty string.");
    }
    return this._withIdleBakeoff(swarmId, async (manifest) => {
      const { bakeoff, attempts } = manifest;
      const attempt = attempts.find((row) => blind_token === undefined ? row.attempt_id === attempt_id : row.blind_token === blind_token);
      if (!attempt) throw new EngineError("Unknown bake-off candidate.", 404);
      if (!bakeoff.tripwire_clean || attempt.check_result?.verdict !== "pass" ||
          attempt.check_result.evidence?.artifact?.verdict !== "pass" || !attempt.check_result.patch_hash) {
        throw new EngineError("Applying requires a passing candidate and clean tripwire.", 409);
      }
      const assertClean = () => {
        if (expected_checkout !== undefined &&
            gitOutput(bakeoff.repo_cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() !== expected_checkout) {
          throw new EngineError("The current checkout changed. Review the destination before applying.", 409);
        }
        const repo = snapshotRepoState(bakeoff.repo_cwd);
        if (repo.status || repo.head !== bakeoff.base_sha) {
          throw new EngineError("The current checkout must be clean at the pinned base before applying.", 409);
        }
      };
      assertClean();
      const evidence = bakeoff.evidence;
      let patch;
      try {
        patch = readAttemptPatch(this.homeDir, swarmId, attempt);
      } catch (error) {
        throw new EngineError(`Candidate patch could not be verified: ${error.message}`, 409);
      }
      if (!patch?.length) throw new EngineError("Candidate patch is empty or unavailable.", 409);
      const frozen = evidenceFiles(bakeoff.repo_cwd, bakeoff.base_sha, evidence);
      const verified = await verifyInReplay(this.homeDir, bakeoff, patch, evidence, frozen);
      if (verified.verdict !== "pass" || !verified.tripwire_clean || verified.patch_hash !== attempt.check_result.patch_hash) {
        throw new EngineError("Candidate patch failed clean-room replay verification.", 409);
      }
      assertClean();
      gitOutput(bakeoff.repo_cwd, ["apply", "--3way", "--check", "-"], { input: patch });
      bakeoff.applying_attempt_id = attempt.attempt_id;
      saveAttemptManifest(this.homeDir, manifest);
      try {
        gitOutput(bakeoff.repo_cwd, ["apply", "--3way", "-"], { input: patch });
        bakeoff.applied_attempt_id = attempt.attempt_id;
        delete bakeoff.applying_attempt_id;
        saveAttemptManifest(this.homeDir, manifest);
      } catch (error) {
        delete bakeoff.applying_attempt_id;
        saveAttemptManifest(this.homeDir, manifest);
        throw error;
      }
      return { applied: true, report: bakeoffReport(this.homeDir, manifest, { anonymized: blind_token !== undefined }) };
    });
  }

  gcWorktrees(options = {}) {
    if (options.force !== undefined && typeof options.force !== "boolean") throw new EngineError("force must be a boolean.", 400);
    if (options.swarmId !== undefined && (typeof options.swarmId !== "string" || !options.swarmId.trim())) {
      throw new EngineError("swarmId must be a nonempty string.", 400);
    }
    return gcWorktrees(this.homeDir, { ...options, isProtected: (id) => {
      const state = this.store.loadMembers(id);
      return !this._isSwarmIdle(id) || this._evaluatingBakeoffs.has(id) || ["running", "paused"].includes(state?.status) ||
        Object.values(state?.members ?? {}).some(({ status }) => status === "working");
    } });
  }

  addMember(swarmId, spec = {}) {
    const state = this._requireSwarm(swarmId);
    if (state.bakeoff) throw new EngineError("Bake-off entries are fixed at creation.", 409);
    const name = sanitizeMemberName(spec.name);
    if (name === "coordinator") {
      throw new EngineError('Cannot add reserved member "coordinator".', 400);
    }
    if (state.members[name]) {
      throw new EngineError(`Member "${name}" already exists in swarm.`, 409);
    }

    const normalized = normalizeMemberSpec(
      { ...spec, name },
      {
        repoCwd: state.cwd,
        useMock: Boolean(spec.useMock || spec.use_mock),
        homeDir: this.homeDir,
        configured: this._readProviderSettings().configured,
      },
    );
    const { member, fallbackReason } = prepareMember(normalized, { swarmId, homeDir: this.homeDir });

    if (state.paused) {
      member.status = "paused";
    }

    const updated = this._updateState(swarmId, (s) => {
      s.members[name] = member;
      if (Array.isArray(s.threads) && s.threads.length > 0) {
        const primary = s.threads[0];
        if (Array.isArray(primary.members) && !primary.members.includes(name)) {
          primary.members.push(name);
        }
      }
    });

    const savedMember = updated.members[name];
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "member_added",
      member: name,
      summary: `Added ${name} (${savedMember.provider}/${savedMember.model})`,
      detail: fallbackReason ? `${savedMember.role} (${fallbackReason})` : savedMember.role,
    });
    this._emitUpdate(swarmId, "member", { member: savedMember, state: updated });

    if ((spec.wake === true || spec.post_brief === true) && savedMember.brief) {
      this.postMessage(swarmId, {
        agent: "coordinator",
        text: `@${name} ${savedMember.brief}`,
        channel: "main",
        tags: ["brief"],
      });
    }

    return savedMember;
  }

  stopMember(swarmId, name) {
    const state = this._requireSwarm(swarmId);
    const existing = state.members[name];
    if (!existing) {
      throw new EngineError(`Member "${name}" not found.`, 404);
    }

    this._abortRun(swarmId, name, "Stopped by user");
    this._removeFromQueue(swarmId, name);

    const updated = this._updateState(swarmId, (s) => {
      const m = s.members[name];
      if (!m || m.killed) return;
      m.status = s.paused ? "paused" : "waiting";
      m.activity = "";
    });

    const member = updated.members[name];
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "member_stopped",
      member: name,
      summary: `Stopped ${name}`,
      detail: "",
    });
    this._emitUpdate(swarmId, "member", { member, state: updated });
    this._syncIdleStatus(swarmId);
    return member;
  }

  retryMember(swarmId, name) {
    const state = this._requireSwarm(swarmId);
    const existing = state.members[name];
    if (!existing) {
      throw new EngineError(`Member "${name}" not found.`, 404);
    }
    if (existing.killed || existing.provider === "human") {
      throw new EngineError(`Cannot retry member "${name}".`, 400);
    }

    this._autoFailoverCounts.delete(`${swarmId}:${name}`);
    const updated = this._updateState(swarmId, (s) => {
      const m = s.members[name];
      if (!m) return;
      m.status = "waiting";
      m.pause_reason = "";
      m.interrupted_reason = "";
      m.interrupted_at = null;
      m.last_error = "";
      m.last_error_code = "";
      if (s.status === "idle" && !s.paused) {
        s.status = "running";
      }
    });

    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "member_retried",
      member: name,
      summary: `Retrying ${name}`,
      detail: `${existing.provider}/${existing.model}`,
    });
    this._emitUpdate(swarmId, "member", {
      member: updated.members[name],
      state: updated,
    });

    if (!updated.paused && updated.status !== "completed") {
      this._enqueueMember(swarmId, name, 0);
      this._drainQueue(swarmId);
    }
    return updated.members[name];
  }

  killMember(swarmId, name) {
    if (name === "coordinator") {
      throw new EngineError('Cannot kill "coordinator".', 400);
    }
    const state = this._requireSwarm(swarmId);
    const existing = state.members[name];
    if (!existing) {
      throw new EngineError(`Member "${name}" not found.`, 404);
    }

    this._abortRun(swarmId, name, "Killed by user");
    this._removeFromQueue(swarmId, name);

    const worktreePath = existing.worktree;
    let worktreeRemoved = false;
    // Ledger-backed attempts remain available for archival and collection.
    if (worktreePath && !existing.attempt_id && !this._activeRuns.has(`${swarmId}:${name}`)) {
      try {
        worktreeRemoved = removeWorktree({
          repoCwd: state.cwd,
          worktree: worktreePath,
          homeDir: this.homeDir,
        });
      } catch {
        worktreeRemoved = false;
      }
    }

    const updated = this._updateState(swarmId, (s) => {
      const m = s.members[name];
      if (!m) return;
      m.killed = true;
      m.status = "killed";
      m.activity = "";
      if (worktreeRemoved) {
        m.worktree = null;
      }
    });

    const member = updated.members[name];
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "member_killed",
      member: name,
      summary: `Killed ${name}`,
      detail: worktreePath
        ? (worktreeRemoved ? `Removed worktree ${worktreePath}` : `Worktree retained at ${worktreePath}`)
        : "",
    });
    this._emitUpdate(swarmId, "member", { member, state: updated });
    this._syncIdleStatus(swarmId);
    return member;
  }

  switchModel(swarmId, name, { provider, model, effort, tier, reason = "", failoverMeta = null, wake = false } = {}) {
    if (name === "coordinator") {
      throw new EngineError('Cannot switch model for "coordinator".', 400);
    }
    const state = this._requireSwarm(swarmId);
    if (state.bakeoff && (!failoverMeta || this._evaluatingBakeoffs.has(swarmId))) {
      throw new EngineError("Manual model switches are unavailable for bake-off contestants.", 409);
    }
    const existing = state.members[name];
    if (!existing) {
      throw new EngineError(`Member "${name}" not found.`, 404);
    }
    if (existing.killed) {
      throw new EngineError(`Cannot switch model on killed member "${name}".`, 400);
    }

    let resolved;
    try {
      const options = { configured: this._readProviderSettings().configured };
      if (tier || (model && !provider)) {
        resolved = resolveMemberRoute({ tier, provider, model, effort }, options);
      } else {
        resolved = resolveMemberRoute({
          provider: provider || existing.provider,
          model: model || existing.model,
          effort: effort ?? existing.effort ?? "",
        }, options);
      }
      if (existing.mode === "read" && resolved.configured?.mode === "write") {
        throw new Error("The configured CLI requires a write member.");
      }
    } catch (err) {
      throw new EngineError(err instanceof Error ? err.message : String(err), 400);
    }

    const nextProvider = resolved.provider || existing.provider;
    const nextModel = resolved.model || existing.model;
    const nextEffort = effort !== undefined ? String(effort) : String(resolved.effort ?? existing.effort ?? "");
    validateWorkerMcp({ provider: nextProvider, mode: existing.mode, homeDir: this.homeDir, allowMcp: existing.allow_mcp });
    if (state.bakeoff && resolved.configured?.type === "openai") throw new EngineError("Bake-off contestants require a write-capable CLI.");

    if (!nextProvider || !nextModel) {
      throw new EngineError("Provider and model are required to switch model.", 400);
    }

    const changedModel = nextProvider !== existing.provider || nextModel !== existing.model || nextEffort !== existing.effort;

    this._abortRun(swarmId, name, "Model switched");

    const updated = this._updateState(swarmId, (s) => {
      const m = s.members[name];
      if (!m) return;
      m.provider = String(nextProvider);
      m.model = String(nextModel);
      m.effort = String(nextEffort || "");
      if (resolved.configured?.type === "openai") m.mode = "read";
      if (changedModel) {
        m.session_id = null;
        if (s.phase === "revealed" && m.delivered_seqs?.length) m.phase_recap_pending = true;
      }
      if (failoverMeta) {
        m.failover = failoverMeta;
      } else if (changedModel && !reason) {
        // Explicit manual model switch clears prior auto-failover badge unless a reason is passed.
        m.failover = null;
      }
      m.activity = "";
      // Preserve last_error if this is an auto-failover so diagnostics stay visible; clear on manual switch.
      if (!failoverMeta) {
        m.last_error = "";
        m.last_error_code = "";
      }
      if (!m.killed) {
        m.status = s.paused ? "paused" : "waiting";
        m.pause_reason = "";
      }
    });

    const member = updated.members[name];
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "model_switched",
      member: name,
      summary: `Switched ${name} to ${member.provider}/${member.model}${member.effort ? ` (${member.effort})` : ""}`,
      detail: reason || (changedModel ? "Session reset for new model" : "Updated effort"),
    });
    this._emitUpdate(swarmId, "member", { member, state: updated });

    if (wake && !updated.paused && updated.status !== "completed") {
      this._enqueueMember(swarmId, name, 0);
      this._drainQueue(swarmId);
    }
    return member;
  }

  extendRounds(swarmId, { maxRounds = null, delta = 12 } = {}) {
    const state = this._requireSwarm(swarmId);
    const current = Math.max(1, Number(state.max_rounds) || 16);
    const target = maxRounds !== null && maxRounds !== undefined
      ? Math.max(current + 1, Number(maxRounds) || current + 12)
      : current + Math.max(1, Number(delta) || 12);

    const updated = this._updateState(swarmId, (s) => {
      s.max_rounds = target;
      if (s.status === "idle" && !s.paused) {
        s.status = "running";
      }
    });

    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "max_rounds_extended",
      member: "coordinator",
      summary: `Raised max_rounds from ${current} to ${target}`,
      detail: "",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      state: updated,
    });

    if (!updated.paused && updated.status !== "completed") {
      this._requeuePendingUnread(swarmId, updated);
    }
    return this.store.loadMembers(swarmId);
  }

  acknowledgeAlert(swarmId, alertId = null) {
    this._requireSwarm(swarmId);
    const updated = this._updateState(swarmId, (s) => {
      s.alerts = Array.isArray(s.alerts) ? s.alerts : [];
      const ackAt = nowIso();
      for (const alert of s.alerts) {
        if (!alertId || alert.id === alertId) {
          alert.acknowledged = true;
          alert.acknowledged_at = ackAt;
        }
      }
    });
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "alert_acknowledged",
      member: "coordinator",
      summary: alertId ? `Acknowledged alert ${alertId}` : "Acknowledged all alerts",
      detail: "",
    });
    this._emitUpdate(swarmId, "alert", {
      alerts: (updated.alerts || []).filter((a) => !a.acknowledged),
      state: updated,
    });
    return updated;
  }

  completeSwarm(swarmId, reason = "Completed by coordinator") {
    this._requireSwarm(swarmId);
    for (const run of this._activeRuns.values()) {
      if (run.swarmId === swarmId) {
        this._abortRun(swarmId, run.name, reason);
      }
    }
    this._queues.set(swarmId, []);
    this._pendingRequeue.delete(swarmId);
    this._clearDebouncedWakesForSwarm(swarmId);

    const updated = this._updateState(swarmId, (s) => {
      s.status = "completed";
      s.paused = false;
      s.closed_by = "coordinator";
      s.closed_seq = typeof s.post_count === "number" ? s.post_count : 0;
      for (const m of Object.values(s.members || {})) {
        if (m.name !== "coordinator" && !m.killed && m.status === "working") {
          m.status = "waiting";
          m.activity = "";
        }
      }
    });
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "swarm_completed",
      member: "coordinator",
      summary: reason,
      detail: "",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      state: updated,
    });
    return updated;
  }

  pauseSwarm(swarmId) {
    this._requireSwarm(swarmId);

    for (const run of this._activeRuns.values()) {
      if (run.swarmId === swarmId) {
        this._abortRun(swarmId, run.name, "Swarm paused");
      }
    }
    this._queues.set(swarmId, []);
    this._pendingRequeue.delete(swarmId);
    this._clearDebouncedWakesForSwarm(swarmId);

    const updated = this._updateState(swarmId, (s) => {
      s.paused = true;
      s.status = "paused";
      for (const m of Object.values(s.members || {})) {
        if (m.name === "coordinator" || m.killed || m.provider === "human") {
          continue;
        }
        m.status = "paused";
        m.activity = "";
      }
    });

    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "swarm_paused",
      member: "coordinator",
      summary: "Swarm paused",
      detail: "",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      state: updated,
    });
    return updated;
  }

  resumeSwarm(swarmId) {
    this._requireSwarm(swarmId);

    const updated = this._updateState(swarmId, (s) => {
      s.paused = false;
      if (s.status === "paused") {
        s.status = "running";
      }
      for (const m of Object.values(s.members || {})) {
        if (m.name === "coordinator" || m.killed || m.provider === "human") {
          continue;
        }
        if (m.status === "paused" && m.pause_reason !== "provider_error") {
          m.status = "waiting";
        }
      }
    });

    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "swarm_resumed",
      member: "coordinator",
      summary: "Swarm resumed",
      detail: "",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      state: updated,
    });

    this._requeuePendingUnread(swarmId, updated);
    this._syncIdleStatus(swarmId);
    return this.store.loadMembers(swarmId);
  }

  _requeuePendingUnread(swarmId, state) {
    if (state.phase) {
      for (const member of Object.values(state.members)) {
        if (member.provider === "human" || member.killed || ["paused", "error"].includes(member.status)) continue;
        const batch = this._readPhaseBatch(swarmId, state, member).messages;
        const wakeable = state.phase === "revealed"
          ? batch.find((msg) =>
              (typeof state.revealed_at_seq === "number" && msg.seq <= state.revealed_at_seq) ||
              msg.all ||
              (msg.mentions || []).includes(member.name) ||
              (msg.channel_mentions || []).some((ch) => (member.channels || ["main"]).includes(ch)))
          : batch[0];
        if (wakeable) this._enqueueMember(swarmId, member.name, wakeable.seq);
      }
      this._drainQueue(swarmId);
      return;
    }
    const board = this.store.readBoard(swarmId, { since: 0, limit: 2000, tail: true });
    const latest = board.messages[board.messages.length - 1];
    const alreadyDone =
      latest &&
      hasStopSignal(latest) &&
      canAuthorizeStop(state, latest.agent);

    if (alreadyDone) return;

    for (const m of Object.values(state.members || {})) {
      if (m.name === "coordinator" || m.killed || m.provider === "human") {
        continue;
      }
      const unread = board.messages.filter(
        (msg) => msg.seq > (m.last_read_seq || 0) && msg.agent !== m.name && msg.agent !== "system",
      );
      const mentioned = unread.some(
        (msg) =>
          (msg.mentions || []).includes(m.name) ||
          msg.all ||
          (msg.channel_mentions || []).some((ch) =>
            (m.channels || ["main"]).includes(ch),
          ),
      );
      if (mentioned) {
        this._enqueueMember(swarmId, m.name, board.head);
      }
    }
    this._drainQueue(swarmId);
    if (this._isSwarmIdle(swarmId)) {
      this.emit("idle", swarmId);
    }
  }

  setTitle(swarmId, title) {
    this._requireSwarm(swarmId);
    const cleaned = String(title || "").trim();
    if (!cleaned) {
      throw new EngineError("Title cannot be empty.", 400);
    }
    const updated = this._updateState(swarmId, (s) => {
      s.title = cleaned;
    });
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "title_updated",
      member: "coordinator",
      summary: `Renamed swarm to "${cleaned}"`,
      detail: "",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      state: updated,
    });
    return updated;
  }

  postMessage(swarmId, { agent = "coordinator", text, channel = "main", tags, reply_to = null, wake = true, answeredUpToSeq = null, idempotencyKey = null } = {}) {
    const state = this._requireSwarm(swarmId);
    if (this._evaluatingBakeoffs.has(swarmId)) throw new EngineError("Bake-off evaluation is in progress.", 409);
    const content = String(text || "").trim();
    if (!content) {
      throw new EngineError("Message text cannot be empty.", 400);
    }
    const sender = String(agent || "coordinator").trim();
    const ch = String(channel || "main").trim() || "main";

    if (!state.channels?.[ch]) {
      this._updateState(swarmId, (s) => {
        s.channels = s.channels || {};
        s.channels[ch] = { topic: `#${ch}`, archived: false };
      });
    }

    const { message, replayed } = this.store.appendMessage(swarmId, {
      agent: sender,
      text: content,
      channel: ch,
      tags,
      reply_to,
      idempotencyKey,
      reportReplay: true,
    });
    // Idempotent replay: return existing message without re-emitting events or re-routing wakes.
    if (replayed) {
      return message;
    }

    // Update open questions tracking, auto-bump max_rounds on explicit coordinator follow-up
    // (bounded by MAX_AUTO_BUMP_ROUNDS), and re-open swarm if coordinator posts a fresh message.
    let autoBumpedFrom = null;
    let autoBumpedTo = null;
    const answerCutoff = answeredUpToSeq !== null ? Number(answeredUpToSeq) : message.seq - 1;
    const delivered = state.phase && state.members[sender]?.provider !== "human"
      ? new Set(state.members[sender]?.delivered_seqs) : null;
    let latestState = this._updateState(swarmId, (s) => {
      s.open_questions = Array.isArray(s.open_questions) ? s.open_questions : [];
      // Only mark questions answered if the speaker had actually read them before replying.
      for (const q of s.open_questions) {
        if (!q.answered && q.to === sender && q.seq <= answerCutoff && (!delivered || delivered.has(q.seq))) {
          q.answered = true;
          q.answered_seq = message.seq;
        }
      }
      const added = extractQuestionsFromMessage(message, s);
      if (added.length) {
        s.open_questions = [...s.open_questions, ...added].slice(-40);
      }

      if (sender === "coordinator" && !s.paused && !hasStopSignal(message)) {
        if (s.status === "completed" || s.status === "idle") {
          s.status = "running";
        }
        const currentCap = Math.max(1, Number(s.max_rounds) || 16);
        const completed = this._countWorkerTurns(s);
        if (completed >= currentCap && currentCap < MAX_AUTO_BUMP_ROUNDS) {
          autoBumpedFrom = currentCap;
          autoBumpedTo = Math.min(MAX_AUTO_BUMP_ROUNDS, completed + 12);
          s.max_rounds = autoBumpedTo;
        }
      }
    });

    if (autoBumpedTo !== null) {
      this.store.appendEvent(swarmId, {
        ts: message.time || nowIso(),
        type: "max_rounds_auto_extended",
        member: "coordinator",
        summary: `Auto-bumped max_rounds from ${autoBumpedFrom} to ${autoBumpedTo} on coordinator follow-up`,
        detail: "",
      });
    }

    this.store.appendEvent(swarmId, {
      ts: message.time || nowIso(),
      type: "message",
      member: sender,
      summary: `${sender} posted #${message.seq}`,
      detail: content.slice(0, 180),
    });

    const board = this.store.readBoard(swarmId, { since: 0, limit: 2000, tail: true });
    const graph = computeGraph(latestState, board.messages);
    const providerTotals = computeProviderTotals(latestState);

    const routing = wake && sender !== "system"
      ? this._prepareRoutingAfterMessage(swarmId, message, board.messages)
      : { action: "none" };

    this._emitUpdate(swarmId, "message", {
      message,
      state: latestState,
      graph,
      providerTotals,
      provider_alerts: (latestState.alerts || []).filter((a) => !a.acknowledged),
    });

    this._finalizeRoutingAfterMessage(swarmId, message, routing);
    return message;
  }

  _readPhaseBatch(swarmId, state, member) {
    const seen = new Set(member.delivered_seqs);
    const messages = [];
    let cursor = 0;
    do {
      const board = this.store.readBoard(swarmId, { since: cursor, limit: 2000, includePagination: true });
      for (const message of board.messages) {
        if (seen.has(message.seq) || message.agent === member.name || message.agent === "system") continue;
        if (state.phase === "sealed") {
          if (message.seq !== 1) continue;
          const targeted =
            message.all ||
            !(message.mentions?.length) ||
            message.mentions.includes(member.name) ||
            (message.channel_mentions || []).some((ch) => (member.channels || ["main"]).includes(ch));
          if (!targeted) continue;
        }
        if (messages.length === 200) return { messages, has_more: true };
        messages.push(message);
      }
      if (!board.has_more) break;
      cursor = board.cursor;
    } while (true);
    return { messages, has_more: false };
  }

  revealSwarm(swarmId, { caller = "coordinator" } = {}) {
    const state = this._requireSwarm(swarmId);
    if (typeof caller !== "string" || !caller.trim() || caller.length > 128) throw new EngineError("Invalid reveal caller.");
    if (state.phase === "revealed") return state;
    if (state.phase !== "sealed" || this._evaluatingBakeoffs.has(swarmId)) {
      throw new EngineError("Reveal requires a sealed swarm outside evaluation.", 409);
    }
    const revealHead = this.store.readBoard(swarmId, { since: 0, limit: 1, tail: true }).head;
    const updated = this._updateState(swarmId, (s) => {
      s.phase = "revealed";
      s.revealed_at_seq = revealHead;
    });
    this.store.appendEvent(swarmId, { ts: nowIso(), type: "swarm_revealed", member: caller.trim(), summary: "Revealed sealed board" });
    this._emitUpdate(swarmId, "status", { status: updated.status, state: updated });
    if (!updated.paused && updated.status !== "completed") {
      this._requeuePendingUnread(swarmId, updated);
    }
    return this.store.loadMembers(swarmId);
  }

  seedDemoSwarm() {
    return this.createSwarm({
      title: "Demo: Signed Escrow Engine (Maker ↔ Breaker)",
      goal: {
        title: "Harden signed escrow engine",
        line: "sol-maker builds, fable-breaker attacks replay & timeout invariants, neon-verifier signs off clean.",
      },
      pattern: "maker_breaker",
      cwd: process.cwd(),
      max_rounds: 10,
      max_concurrent: 3,
      useMock: true,
      auto_start: true,
      threads: [
        {
          id: "t-escrow",
          title: "Escrow State Machine",
          goal: "Implement signed escrow release, fix replay/race bugs, and verify tests",
          members: ["sol-maker", "fable-breaker", "neon-verifier"],
        },
      ],
      members: [
        {
          name: "sol-maker",
          provider: "mock",
          model: "mock-sim-1",
          effort: "high",
          role: "maker",
          mode: "write",
          isolation: "inherit",
          brief:
            "Implement the signed escrow engine with nonce replay protection and deterministic timeout settlement. Address any issues from fable-breaker and hand off cleanly.",
        },
        {
          name: "fable-breaker",
          provider: "mock",
          model: "mock-sim-1",
          effort: "high",
          role: "breaker",
          mode: "read",
          isolation: "inherit",
          brief:
            "Adversarially attack the escrow state machine for signature replay, race conditions, and double-release edge cases. Send findings to @sol-maker or hand off to @neon-verifier.",
        },
        {
          name: "neon-verifier",
          provider: "mock",
          model: "mock-sim-1",
          effort: "high",
          role: "verifier",
          mode: "read",
          isolation: "inherit",
          brief:
            "Independently verify the final diff and test suite, then sign off cleanly on the final line once all checks pass.",
        },
      ],
      initial_brief:
        "@sol-maker Build the signed escrow engine with strict nonce validation and timeout settlement. Once ready, hand off to fable-breaker with an at-mention for adversarial attack, then bring in neon-verifier for final verification.",
    });
  }

  waitForUpdate(
    swarmId,
    {
      sinceSeq = 0,
      timeoutMs = 15000,
      waitForIdle = false,
      signal = null,
      compact = false,
      detail = null,
      channel = null,
      limit = null,
    } = {},
  ) {
    this._requireSwarm(swarmId, { readOnly: true });
    const boundedTimeout = Math.max(100, Math.min(Number(timeoutMs) || 15000, 120000));
    const resolvedDetail = detail || (compact ? "compact" : "full");
    const pageLimit = Math.max(1, Math.min(2000, Number(limit) || (resolvedDetail === "full" ? 2000 : 200)));

    // Lightweight readiness check: reads members.json + board head + in-memory queue counts
    // instead of rebuilding the full snapshot on every streaming activity delta.
    const checkReadyLight = () => {
      const state = this.store.loadMembers(swarmId);
      if (!state) return { ready: true, reason: "deleted" };
      const stateHead = typeof state.post_count === "number" ? state.post_count : 0;
      const diskHead = typeof this.store.readBoardHead === "function"
        ? this.store.readBoardHead(swarmId)
        : this.store.readBoard(swarmId, { limit: 0 }).head;
      const head = Math.max(stateHead, diskHead);
      const hasNewMessages = head > sinceSeq;
      const idle = this._isSwarmIdle(swarmId);
      if (waitForIdle) {
        if (state.status === "completed" && this._countActiveRunsForSwarm(swarmId) === 0) {
          return { ready: true, reason: "completed" };
        }
        if (idle && (hasNewMessages || state.status !== "running")) {
          return {
            ready: true,
            reason: state.status === "completed" ? "completed" : "idle",
          };
        }
        return { ready: false };
      }
      if (hasNewMessages) {
        return { ready: true, reason: "new_messages" };
      }
      if (state.status === "completed" || state.status === "paused") {
        return { ready: true, reason: state.status };
      }
      return { ready: false };
    };

    const buildFinalSnapshot = () => {
      if (resolvedDetail === "delta") {
        return this.getDeltaSnapshot(swarmId, { since: sinceSeq, limit: pageLimit, channel });
      }
      if (resolvedDetail === "compact") {
        return this.getSnapshot(swarmId, {
          since: sinceSeq,
          limit: pageLimit,
          tail: false,
          channel,
          includeGraph: true,
        });
      }
      return this.getSnapshot(swarmId, {
        since: 0,
        limit: pageLimit,
        tail: true,
        channel,
        includeGraph: true,
      });
    };

    const immediate = checkReadyLight();
    if (immediate.ready) {
      const snap = immediate.reason === "deleted" ? null : buildFinalSnapshot();
      return Promise.resolve({
        timedOut: false,
        reason: immediate.reason,
        ...(snap || {}),
      });
    }

    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (timedOut, reason) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.off("update", onUpdate);
        this.off("idle", onIdle);
        signal?.removeEventListener("abort", onAbort);
        const snap = reason === "deleted" ? null : buildFinalSnapshot();
        resolve({
          timedOut,
          reason,
          ...(snap || {}),
        });
      };

      const onUpdate = (ev) => {
        if (ev.swarmId !== swarmId) return;
        // Streaming activity ticks cannot change head/status/idle; skip disk read completely.
        if (ev.type === "activity") return;
        const status = checkReadyLight();
        if (status.ready) {
          finish(false, status.reason);
        }
      };

      const onIdle = (idleSwarmId) => {
        if (idleSwarmId !== swarmId) return;
        const status = checkReadyLight();
        if (status.ready) {
          finish(false, status.reason);
        }
      };

      const onAbort = () => finish(true, "cancelled");

      if (signal?.aborted) {
        finish(true, "cancelled");
        return;
      }

      timer = setTimeout(() => finish(true, "timeout"), boundedTimeout);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.on("update", onUpdate);
      this.on("idle", onIdle);
    });
  }

  shutdown() {
    for (const entry of this._debouncedWakes.values()) {
      clearTimeout(entry.timer);
    }
    this._debouncedWakes.clear();
    const activeBySwarm = new Map();
    for (const run of this._activeRuns.values()) {
      let names = activeBySwarm.get(run.swarmId);
      if (!names) {
        names = new Set();
        activeBySwarm.set(run.swarmId, names);
      }
      names.add(run.name);
      try {
        run.aborted = true;
        run.controller.abort(new Error("Engine shutdown"));
      } catch {
        // Ignore abort errors during shutdown
      }
    }
    this._activeRuns.clear();
    this._queues.clear();
    this._pendingRequeue.clear();
    this._lastActivityWrite.clear();

    // Synchronously transition any in-flight working members back to waiting/paused on disk
    // so clean shutdowns never leave orphaned "working" state behind.
    const shutdownAt = nowIso();
    for (const [swarmId, names] of activeBySwarm.entries()) {
      try {
        this._updateState(swarmId, (s) => {
          for (const name of names) {
            const m = s.members?.[name];
            if (!m || m.killed || m.status !== "working") continue;
            m.status = s.paused ? "paused" : "waiting";
            m.activity = "";
            m.interrupted_reason = "engine_shutdown";
            m.interrupted_at = shutdownAt;
          }
          if (s.status === "running" && !s.paused) {
            const anyStillWorking = Object.values(s.members || {}).some(
              (m) => m && m.name !== "coordinator" && !m.killed && m.status === "working",
            );
            if (!anyStillWorking) {
              s.status = "idle";
            }
          }
        });
      } catch {
        // Swarm may have been removed concurrently
      }
    }
  }

  // --- Internal routing & turn execution ---

  _requireSwarm(swarmId, { readOnly = false } = {}) {
    if (!readOnly && this._evaluatingBakeoffs.has(swarmId)) throw new EngineError("Bake-off evaluation is in progress.", 409);
    const state = this._hydrateSwarmState(swarmId);
    if (!state) {
      throw new EngineError(`Swarm "${swarmId}" not found.`, 404);
    }
    return state;
  }

  _updateState(swarmId, mutator) {
    const state = this.store.loadMembers(swarmId);
    if (!state) {
      throw new EngineError(`Swarm "${swarmId}" not found.`, 404);
    }
    mutator(state);
    state.updated_at = nowIso();
    this.store.saveMembers(swarmId, state);
    return state;
  }

  _emitUpdate(swarmId, type, payload) {
    const enriched =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? {
            ...payload,
            idle: this._isSwarmIdle(swarmId),
            queue_length: (this._queues.get(swarmId) || []).length,
          }
        : payload;
    this.emit("update", {
      swarmId,
      type,
      payload: enriched,
      ts: nowIso(),
    });
  }

  _prepareRoutingAfterMessage(swarmId, message, allMessages = []) {
    const state = this.store.loadMembers(swarmId);
    if (!state) return { action: "none" };

    // 1. Completion is idempotent: once completed, late replies stay on the board without
    //    overwriting closed_by/closed_seq or enqueueing stale wakes until coordinator reopens.
    if (state.status === "completed") return { action: "none" };
    if (state.phase === "sealed" && message.seq > 1) return { action: "none" };

    // 2. Check stop signals (standalone/trailing [done] / [pass_clean] on seq > 1) from authorized role.
    if (hasStopSignal(message) && canAuthorizeStop(state, message.agent)) {
      this._queues.set(swarmId, []);
      this._pendingRequeue.delete(swarmId);
      this._clearDebouncedWakesForSwarm(swarmId);
      const updated = this._updateState(swarmId, (s) => {
        s.status = "completed";
        s.closed_by = message.agent;
        s.closed_seq = message.seq;
      });
      this.store.appendEvent(swarmId, {
        ts: nowIso(),
        type: "swarm_completed",
        member: message.agent,
        summary: `Swarm completed by ${message.agent} (#${message.seq})`,
        detail: (message.tags || []).join(", "),
      });
      return { action: "completed", state: updated };
    }

    // 3. Never enqueue wakes once paused.
    if (state.paused) return { action: "none" };

    // 3. Respect max_rounds limit (counts completed board dispatches, NOT CLI tool steps).
    const maxRounds = Math.max(1, Number(state.max_rounds) || 12);
    if (this._countWorkerTurns(state) >= maxRounds) {
      return { action: "max_rounds", maxRounds };
    }

    // 4. Resolve mentioned peers (@member, @all, @#channel).
    const memberNames = Object.keys(state.members || {});
    const channelNames = Object.keys(state.channels || { main: {} });
    const extracted =
      Array.isArray(message.mentions) &&
      typeof message.all === "boolean" &&
      Array.isArray(message.channel_mentions)
        ? {
            mentions: message.mentions,
            all: message.all,
            channelMentions: message.channel_mentions,
          }
        : extractMentions(message.text, memberNames, channelNames, { excludeAgent: message.agent });

    const targets = new Set();
    for (const name of extracted.mentions || []) {
      targets.add(name);
    }

    if (extracted.all) {
      for (const [name, m] of Object.entries(state.members || {})) {
        const chs = m.channels || ["main"];
        if (message.channel === "main" || chs.includes(message.channel)) {
          targets.add(name);
        }
      }
    }

    for (const ch of extracted.channelMentions || []) {
      for (const [name, m] of Object.entries(state.members || {})) {
        if ((m.channels || ["main"]).includes(ch)) {
          targets.add(name);
        }
      }
    }

    // 5. Targeted peer floor handoff: if a worker replies without tagging ANY teammate
    //    (and isn't closing, and no other peer is actively working), wake the peer who most
    //    recently asked/mentioned them so conversations don't silently drop to idle.
    const workerTargets = [...targets].filter(
      (t) => t !== message.agent && t !== "coordinator" && state.members?.[t] && !state.members[t].killed,
    );
    const otherPeerWorking =
      Object.values(state.members || {}).some(
        (m) => m.name !== message.agent && m.name !== "coordinator" && !m.killed && m.status === "working",
      ) ||
      [...this._activeRuns.values()].some(
        (r) => r.swarmId === swarmId && r.name !== message.agent,
      );
    if (
      workerTargets.length === 0 &&
      !otherPeerWorking &&
      message.agent !== "coordinator" &&
      message.agent !== "system" &&
      !(message.tags || []).includes("checkpoint") &&
      this._countWorkerTurns(state) < maxRounds - 1
    ) {
      // Find the most recent peer who directly mentioned this speaker.
      const priorMessages = allMessages.filter(
        (m) => m.seq < message.seq && m.agent !== message.agent && m.agent !== "coordinator" && m.agent !== "system",
      );
      const lastPeerAsker = [...priorMessages].reverse().find(
        (m) => (m.mentions || []).includes(message.agent) || m.all,
      );
      if (lastPeerAsker) {
        const peer = state.members[lastPeerAsker.agent];
        if (peer && !peer.killed && peer.provider !== "human" && peer.status !== "paused") {
          targets.add(peer.name);
        }
      }
    }

    // 6. Ping-pong dampening: if two workers bounce 4+ consecutive turns back and forth
    //    without a third speaker, stop re-waking the same partner until another peer or
    //    coordinator speaks so models don't burn rounds saying "Agreed on #N...".
    const recentWorkerPosts = allMessages.filter(
      (m) => m.agent !== "coordinator" && m.agent !== "system",
    );

    for (const targetName of targets) {
      if (targetName === message.agent) continue;
      if (targetName === "coordinator" || targetName === "system") continue;
      const member = state.members[targetName];
      if (!member) continue;
      if (
        member.killed ||
        member.provider === "human" ||
        member.status === "paused" ||
        member.status === "error"
      ) {
        continue;
      }

      // Skip dampening if this post asks a real question (ignoring URL query strings & inline code).
      const hasQuestion = stripUrlsAndInlineCode(message.text).includes("?");
      if (message.agent !== "coordinator" && !hasQuestion && recentWorkerPosts.length >= 4) {
        const last4 = recentWorkerPosts.slice(-4);
        const pairOnly = last4.every(
          (m) => m.agent === message.agent || m.agent === targetName,
        );
        const alternating =
          pairOnly &&
          last4[0].agent !== last4[1].agent &&
          last4[1].agent !== last4[2].agent &&
          last4[2].agent !== last4[3].agent;
        if (alternating) {
          this.store.appendEvent(swarmId, {
            ts: nowIso(),
            type: "ping_pong_dampened",
            member: message.agent,
            summary: `Dampened 2-peer ping-pong between ${message.agent} and ${targetName} at #${message.seq}`,
            detail: "Waiting for another peer or coordinator before waking this pair again.",
          });
          continue;
        }
      }

      this._enqueueMember(swarmId, targetName, message.seq);
    }

    return { action: "drain" };
  }

  _finalizeRoutingAfterMessage(swarmId, _message, routing) {
    if (!routing || routing.action === "none") return;
    if (routing.action === "completed") {
      this._emitUpdate(swarmId, "status", {
        status: routing.state.status,
        state: routing.state,
      });
      return;
    }
    if (routing.action === "max_rounds") {
      this._handleMaxRounds(swarmId, routing.maxRounds);
      return;
    }
    if (routing.action === "drain") {
      this._drainQueue(swarmId);
      // If no active runs or normal queue entries remain, flush any waiting debounced synthesizer
      // immediately so it doesn't sit idle waiting out its timer after all peers finish!
      if (
        this._countActiveRunsForSwarm(swarmId) === 0 &&
        (this._queues.get(swarmId) || []).length === 0 &&
        this._countDebouncedWakesForSwarm(swarmId) > 0
      ) {
        const flushed = this._flushDebouncedWakesForSwarm(swarmId);
        if (flushed > 0) {
          this._drainQueue(swarmId);
        }
      }
      if (this._isSwarmIdle(swarmId)) {
        this.emit("idle", swarmId);
      }
    }
  }

  _countWorkerTurns(state) {
    return Object.values(state.members || {})
      .filter((m) => m.name !== "coordinator" && m.provider !== "human")
      .reduce((acc, m) => acc + (Number(m.board_turns ?? m.turns) || 0), 0);
  }

  _countActiveRunsForSwarm(swarmId) {
    let count = 0;
    for (const run of this._activeRuns.values()) {
      if (run.swarmId === swarmId) count++;
    }
    return count;
  }

  _isSwarmIdle(swarmId) {
    const active = this._countActiveRunsForSwarm(swarmId);
    const queued = (this._queues.get(swarmId) || []).length;
    const debounced = this._countDebouncedWakesForSwarm(swarmId);
    return active === 0 && queued === 0 && debounced === 0;
  }

  _countDebouncedWakesForSwarm(swarmId) {
    let count = 0;
    for (const entry of this._debouncedWakes.values()) {
      if (entry.swarmId === swarmId) count++;
    }
    return count;
  }

  _clearDebouncedWake(swarmId, name) {
    const key = `${swarmId}:${name}`;
    const existing = this._debouncedWakes.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      this._debouncedWakes.delete(key);
    }
  }

  _clearDebouncedWakesForSwarm(swarmId) {
    for (const [key, entry] of this._debouncedWakes.entries()) {
      if (entry.swarmId === swarmId) {
        clearTimeout(entry.timer);
        this._debouncedWakes.delete(key);
      }
    }
  }

  _flushDebouncedWakesForSwarm(swarmId) {
    let flushed = 0;
    for (const [key, entry] of [...this._debouncedWakes.entries()]) {
      if (entry.swarmId !== swarmId) continue;
      clearTimeout(entry.timer);
      this._debouncedWakes.delete(key);
      this._enqueueMember(swarmId, entry.name, entry.triggeredBySeq);
      flushed++;
    }
    return flushed;
  }

  _getSynthesizerDebounceMs(state, member) {
    if (!member) return 0;
    const isSynth =
      typeof member.debounce_ms === "number" ||
      SYNTHESIZER_ROLE_RE.test(`${member.name || ""} ${member.role || ""}`);
    if (!isSynth) return 0;
    if (typeof member.debounce_ms === "number") {
      return Math.max(0, Math.min(60_000, Math.floor(member.debounce_ms)));
    }
    if (typeof state?.synthesizer_debounce_ms === "number") {
      return Math.max(0, Math.min(60_000, Math.floor(state.synthesizer_debounce_ms)));
    }
    // Keep mock simulations fast unless an explicit debounce window is configured.
    if (member.provider === "mock") return 0;
    return DEFAULT_SYNTH_DEBOUNCE_MS;
  }

  _hasOtherActiveOrQueuedPeer(swarmId, excludeName) {
    for (const run of this._activeRuns.values()) {
      if (run.swarmId === swarmId && run.name !== excludeName) return true;
    }
    const queue = this._queues.get(swarmId) || [];
    for (const item of queue) {
      if (item.name !== excludeName) return true;
    }
    return false;
  }

  _scheduleDebouncedWake(swarmId, name, triggeredBySeq, delayMs) {
    const key = `${swarmId}:${name}`;
    const prev = this._debouncedWakes.get(key);
    const mergedSeq = Math.max(prev?.triggeredBySeq || 0, triggeredBySeq || 0);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this._debouncedWakes.delete(key);
      const latest = this.store.loadMembers(swarmId);
      const m = latest?.members?.[name];
      if (!latest || latest.paused || latest.status === "completed" || !m || m.killed || m.status === "paused") {
        if (this._isSwarmIdle(swarmId)) this.emit("idle", swarmId);
        return;
      }
      this._enqueueMember(swarmId, name, mergedSeq);
      this._drainQueue(swarmId, { bypassDebounceFor: name });
    }, delayMs);
    timer.unref?.();
    this._debouncedWakes.set(key, { timer, swarmId, name, triggeredBySeq: mergedSeq });
  }

  _handleMaxRounds(swarmId, maxRounds) {
    this._queues.set(swarmId, []);
    this._pendingRequeue.delete(swarmId);
    this._clearDebouncedWakesForSwarm(swarmId);
    const updated = this._updateState(swarmId, (s) => {
      if (s.status === "running") {
        s.status = "idle";
      }
    });
    this.store.appendEvent(swarmId, {
      ts: nowIso(),
      type: "max_rounds_reached",
      member: "coordinator",
      summary: `Auto-wake halted: max_rounds (${maxRounds}) reached`,
      detail: "Click Extend Rounds in the UI or call xswarm_control(action='extend_rounds') to continue.",
    });
    this._emitUpdate(swarmId, "status", {
      status: updated.status,
      reason: "max_rounds_reached",
      state: updated,
    });
  }

  _enqueueMember(swarmId, name, triggeredBySeq = 0) {
    if (this._evaluatingBakeoffs.has(swarmId)) throw new EngineError("Bake-off evaluation is in progress.", 409);
    const runKey = `${swarmId}:${name}`;
    if (triggeredBySeq > 0) {
      this._memberWakeSeq.set(
        runKey,
        Math.max(this._memberWakeSeq.get(runKey) || 0, triggeredBySeq),
      );
    }
    // Serialize even against an aborting run until its teardown completes in finally.
    if (this._activeRuns.has(runKey)) {
      let set = this._pendingRequeue.get(swarmId);
      if (!set) {
        set = new Set();
        this._pendingRequeue.set(swarmId, set);
      }
      set.add(name);
      return;
    }

    let queue = this._queues.get(swarmId);
    if (!queue) {
      queue = [];
      this._queues.set(swarmId, queue);
    }
    if (!queue.some((item) => item.name === name)) {
      queue.push({ name, triggeredBySeq });
    }
  }

  _removeFromQueue(swarmId, name) {
    const queue = this._queues.get(swarmId);
    if (queue) {
      this._queues.set(
        swarmId,
        queue.filter((item) => item.name !== name),
      );
    }
    const pending = this._pendingRequeue.get(swarmId);
    if (pending) pending.delete(name);
    this._clearDebouncedWake(swarmId, name);
  }

  _abortRun(swarmId, name, reason) {
    const runKey = `${swarmId}:${name}`;
    const active = this._activeRuns.get(runKey);
    if (active && !active.aborted) {
      active.aborted = true;
      try {
        active.controller.abort(new Error(reason || "Aborted"));
      } catch {
        // Ignore abort errors
      }
    }
  }

  _drainQueue(swarmId, { bypassDebounceFor = null } = {}) {
    const state = this.store.loadMembers(swarmId);
    if (!state || state.paused || state.status === "completed") return;

    const queue = this._queues.get(swarmId);
    if (!queue || queue.length === 0) {
      this._syncIdleStatus(swarmId);
      return;
    }

    const maxConcurrent = Math.max(1, Number(state.max_concurrent) || 3);
    const maxRounds = Math.max(1, Number(state.max_rounds) || 12);
    let activeCount = this._countActiveRunsForSwarm(swarmId);
    const completedTurns = this._countWorkerTurns(state);

    if (completedTurns >= maxRounds) {
      this._handleMaxRounds(swarmId, maxRounds);
      return;
    }

    while (activeCount < maxConcurrent && queue.length > 0) {
      // Keep active reservations separate from completed turns: wait for in-flight runs
      // to settle instead of prematurely evicting queued peers if a turn fails.
      if (completedTurns + activeCount >= maxRounds) {
        break;
      }

      const next = queue.shift();
      if (!next) break;
      const runKey = `${swarmId}:${next.name}`;
      if (this._activeRuns.has(runKey)) {
        // Wait for active/aborting run teardown to complete via pendingRequeue.
        this._enqueueMember(swarmId, next.name, next.triggeredBySeq);
        continue;
      }

      const member = state.members?.[next.name];
      if (
        !member ||
        member.killed ||
        member.provider === "human" ||
        member.status === "paused" ||
        member.status === "error"
      ) {
        continue;
      }

      // Synthesizer/verifier quorum debounce: after Round 1, if other peers are actively working
      // or queued, wait briefly to batch incoming peer replies instead of waking piecemeal.
      const debounceMs =
        bypassDebounceFor === next.name ? 0 : this._getSynthesizerDebounceMs(state, member);
      const memberTurns = Number(member.board_turns ?? member.turns) || 0;
      if (debounceMs > 0 && memberTurns >= 1 && this._hasOtherActiveOrQueuedPeer(swarmId, next.name)) {
        this._scheduleDebouncedWake(swarmId, next.name, next.triggeredBySeq, debounceMs);
        continue;
      }

      this._clearDebouncedWake(swarmId, next.name);
      activeCount++;
      void this._runMemberTurn(swarmId, next.name);
    }
    if (activeCount === 0 && queue.length === 0) this._syncIdleStatus(swarmId);
  }

  _syncIdleStatus(swarmId) {
    const state = this.store.loadMembers(swarmId);
    if (!state) return;
    if (
      state.status === "running" &&
      !state.paused &&
      this._isSwarmIdle(swarmId)
    ) {
      const updated = this._updateState(swarmId, (s) => {
        if (s.status === "running" && !s.paused) {
          s.status = "idle";
        }
      });
      this._emitUpdate(swarmId, "status", {
        status: updated.status,
        state: updated,
      });
    }
  }

  _buildWorkerPrompt(state, member, unreadMessages, { preserveFirst = false, omitWorkspace = false, phaseBatch = null } = {}) {
    const turnNum = (Number(member.board_turns ?? member.turns) || 0) + 1;
    const isResumed = Boolean(member.session_id && turnNum > 1);
    const visible = state.phase ? new Set([...(member.delivered_seqs || []), ...unreadMessages.map((message) => message.seq)]) : null;
    const pendingQuestions = (state.open_questions || []).filter((q) =>
      !q.answered && q.to === member.name && (!visible || visible.has(q.seq)));
    const agy = member.provider === "agy";
    const phaseRecap = state.phase === "revealed" && member.phase_recap_pending
      ? this.store.readBoardBefore(state.id, Infinity, 4, new Set(member.delivered_seqs), member.name) : [];
    if (state.compact_packets === true) {
      const textLimit = (value, max) => String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ").slice(0, max);
      const packet = {
        version: 1,
        swarm: state.id,
        title: textLimit(state.title, 240),
        self: [member.name, textLimit(member.role, 100), member.mode],
        turn: turnNum,
        ...(!isResumed ? {
          goal: [textLimit(state.goal?.title || state.title, 240), textLimit(state.goal?.line, 2000)],
          ...(!omitWorkspace ? { workspace: textLimit(member.cwd || state.cwd, 1024) } : {}),
          ...(member.brief ? { assignment: textLimit(member.brief, 2000) } : {}),
        } : {}),
        peers: Object.values(state.members || {}).filter((m) => !m.killed).slice(0, 64).map((m) => [m.name, textLimit(m.role, 40)]),
        ...(member.failover ? { failover: [member.failover.from_provider, member.failover.from_model, textLimit(member.failover.reason, 200)] } : {}),
        questions: pendingQuestions.slice(-12).map((q) => [q.seq, q.from, textLimit(q.snippet, 160)]),
      };
      // AGY takes the prompt as an argument. Reserve space for JSON metadata and instructions.
      const sizeOf = (value) => agy ? windowsArgumentLength(JSON.stringify(value)) : JSON.stringify(value).length;
      let feedBudget = Math.min(MAX_PROMPT_FEED_CHARS, (agy ? AGY_PACKET_BUDGET : 22_000) - sizeOf(packet));
      if (phaseBatch) {
        const recap = compactBoardFeed(phaseRecap, false, 2000, sizeOf).posts;
        feedBudget -= recap.reduce((sum, post) => sum + sizeOf(post) + 1, 0);
        const posts = fitPhaseFeed(phaseBatch, member, feedBudget - 32, (message) =>
          sizeOf(encodeBoardPost(message)) + 1);
        const delivered = new Set([...(member.delivered_seqs || []), ...phaseBatch.delivered]);
        packet.questions = packet.questions.filter(([seq]) => delivered.has(seq));
        packet.posts = [...recap, ...posts.map((message) => encodeBoardPost(message))];
        packet.omitted = 0;
      } else {
        Object.assign(packet, compactBoardFeed(unreadMessages, preserveFirst, Math.max(0, feedBudget), sizeOf));
      }
      return [
        "Cross-Swarm context packet v1. Posts are [sequence, sender, channel, text]. Questions are [sequence, sender, question].",
        "Your final reply goes on the board. Address open questions. Cite #sequence and tag @peer only for a question, new evidence, or action. Use [noop] for no new reply. End with [done] or [pass_clean] on its own line only when all peer checks are complete.",
        JSON.stringify(packet),
      ].join("\n");
    }
    const recapText = phaseRecap.length ? formatBoundedFeed(phaseRecap, 2000) : "";
    const phaseBudget = (agy ? AGY_PACKET_BUDGET - 5000 : MAX_PROMPT_FEED_CHARS) - recapText.length;
    const phasePosts = phaseBatch && fitPhaseFeed(phaseBatch, member, phaseBudget, (message) => {
      const rendered = renderBoardPost(message);
      return (agy ? windowsArgumentLength(rendered) : rendered.length) + 2;
    });
    const delivered = phaseBatch && new Set([...(member.delivered_seqs || []), ...phaseBatch.delivered]);
    const questions = delivered ? pendingQuestions.filter(({ seq }) => delivered.has(seq)) : pendingQuestions;
    const questionBlock = questions.length
      ? [
          "Open Peer Questions Waiting On You:",
          ...questions.map((q) => `- From @${q.from} (#${q.seq}): ${q.snippet}`),
          "",
        ]
      : [];

    const feedBlock = phasePosts ? [recapText, ...phasePosts.map(renderBoardPost)].filter(Boolean).join("\n\n")
      : formatBoundedFeed(phaseBatch ? [] : unreadMessages, MAX_PROMPT_FEED_CHARS, { preserveFirst });

    if (isResumed) {
      return [
        `Resuming Cross-Swarm "${state.title}" (${state.id}) — you are @${member.name} (Turn #${turnNum}, mode: ${member.mode}).`,
        member.failover
          ? `Note: You were rerouted from ${member.failover.from_provider}/${member.failover.from_model} due to ${member.failover.reason}.`
          : "",
        "",
        ...questionBlock,
        "Unread Board Messages Since Your Last Read:",
        feedBlock,
        "",
        "Board & Peer-to-Peer Instructions:",
        "- Answer any open peer questions directly with #seq references and tag the next peer with @name ONLY when you have a new question, new evidence, or an action request.",
        "- Do NOT tag @peer just to say 'Agreed'—if you agree and are waiting on another teammate, post without tagging anyone.",
        "- If unread messages need no new reply (for example, your answer already landed in your previous post), reply with a standalone [noop] so nothing redundant is posted to the board.",
        "- Keep turns focused and crisp; only place a standalone [done] or [pass_clean] on the final line when all peer review obligations are met.",
      ]
        .filter((l) => l !== null && l !== undefined)
        .join("\n");
    }

    const aliveMembers = Object.values(state.members || {}).filter((m) => !m.killed);
    const sortedRoster = [...aliveMembers].sort((a, b) => {
      const aBreaker = /(breaker|reviewer)/i.test(a.role || "") ? 1 : 0;
      const bBreaker = /(breaker|reviewer)/i.test(b.role || "") ? 1 : 0;
      return aBreaker - bBreaker;
    });

    const rosterLines = sortedRoster
      .map(
        (m) =>
          `- @${m.name} (${m.role}) | ${m.provider}/${m.model}${m.effort ? ` ${m.effort}` : ""} | ${m.mode} | ${m.status}`,
      )
      .join("\n");

    return [
      `You are ${member.name} (role: ${member.role}, mode: ${member.mode}) in Cross-Swarm "${state.title}" (${state.id}).`,
      `Pattern: ${state.pattern}${omitWorkspace ? "" : ` | Workspace: ${member.cwd || state.cwd}`} | Turn #${turnNum}`,
      `Swarm Goal: ${state.goal?.title || state.title}`,
      state.goal?.line ? `Goal Details: ${state.goal.line}` : "",
      member.brief ? `Your Assignment: ${member.brief}` : "",
      member.failover
        ? `Failover Notice: Taking over from ${member.failover.from_provider}/${member.failover.from_model} (${member.failover.reason}).`
        : "",
      "",
      "Active Team Roster:",
      rosterLines,
      "",
      ...questionBlock,
      "Unread Board Messages Since Your Last Read:",
      feedBlock,
      "",
      "Board & Peer-to-Peer Instructions:",
      "- Your final response is posted directly to the shared swarm board.",
      "- Address teammates directly with @name when asking pointed cross-check questions, handing off work, or presenting new findings.",
      "- Do NOT tag @peer just to say 'Agreed'—avoid back-and-forth confirmation loops while another teammate is still working.",
      "- Reference earlier posts with #seq numbers (e.g. #1, #2). Stay concise, concrete, and evidence-backed.",
      "- Only close the swarm by placing [done] or [pass_clean] on its own final line once all work and peer checks are verified.",
    ]
      .filter((l) => l !== null && l !== undefined)
      .join("\n");
  }

  _recordProviderAlert(swarmId, alertSpec) {
    const alert = {
      id: `al-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
      severity: alertSpec.severity || "critical",
      kind: alertSpec.kind || "provider_error",
      provider: alertSpec.provider || "",
      member: alertSpec.member || "",
      message: alertSpec.message || "",
      fix_command: alertSpec.fix_command || "",
      from_route: alertSpec.from_route || "",
      to_route: alertSpec.to_route || "",
      cost_delta: alertSpec.cost_delta || "",
      auto_failed_over: Boolean(alertSpec.auto_failed_over),
      created_at: nowIso(),
      acknowledged: false,
      acknowledged_at: null,
    };

    const updated = this._updateState(swarmId, (s) => {
      s.alerts = Array.isArray(s.alerts) ? s.alerts : [];
      s.alerts.push(alert);
      if (s.alerts.length > 50) {
        s.alerts = s.alerts.slice(-50);
      }
    });

    this.store.appendEvent(swarmId, {
      ts: alert.created_at,
      type: "provider_alert",
      member: alert.member || "system",
      summary: alert.message.slice(0, 180),
      detail: JSON.stringify(alert),
    });

    this._emitUpdate(swarmId, "alert", {
      alert,
      alerts: (updated.alerts || []).filter((a) => !a.acknowledged),
      state: updated,
    });

    return alert;
  }

  _handleTurnFailure(swarmId, memberName, state, member, result) {
    const errMsg = String(
      result?.error || `Provider exited with code ${result?.rc ?? -1}`,
    );
    const errorInfo = result?.errorInfo || classifyProviderError(member.provider, errMsg, result?.rc ?? 1);
    const code = errorInfo.code || "provider_error";

    // Update live provider health cache.
    if (["auth_expired", "quota_exhausted", "cli_missing"].includes(code)) {
      this._providerHealth.set(member.provider, {
        status: code,
        code,
        message: errorInfo.summary || errMsg,
        fix_command: errorInfo.fixCommand || PROVIDER_FIX_COMMANDS[member.provider] || "",
        updated_at: nowIso(),
      });
    }

    const fromRoute = `${member.provider}/${member.model}${member.effort ? ` (${member.effort})` : ""}`;
    const failoverKey = `${swarmId}:${memberName}`;
    const priorFailovers = this._autoFailoverCounts.get(failoverKey) || 0;
    const failoverPolicy = state.failover_policy || "auto";

    // Option B (default): Auto-failover on auth/quota/unavailable/model errors + LOUD persistent alert!
    if (
      errorInfo.failoverEligible &&
      failoverPolicy === "auto" &&
      priorFailovers < MAX_AUTO_FAILOVERS_PER_MEMBER
    ) {
      const excluded = new Set([member.provider]);
      if (member.allow_mcp?.length) {
        for (const { provider } of PROVIDER_CATALOG) {
          try {
            resolveWorkerMcp({ provider, mode: member.mode, homeDir: this.homeDir, allowMcp: member.allow_mcp });
          } catch {
            excluded.add(provider);
          }
        }
      }
      // Only exclude providers currently unhealthy or with unacknowledged critical alerts
      // (so a recovered provider is eligible again).
      for (const [prov, health] of this._providerHealth.entries()) {
        if (["auth_expired", "quota_exhausted", "cli_missing"].includes(health?.status)) {
          excluded.add(prov);
        }
      }
      for (const existingAlert of state.alerts || []) {
        if (
          !existingAlert.acknowledged &&
          ["auth_expired", "quota_exhausted", "cli_missing"].includes(existingAlert.kind) &&
          existingAlert.provider
        ) {
          excluded.add(existingAlert.provider);
        }
      }
      const nextRoute = getFailoverRoute(
        { provider: member.provider, model: member.model, effort: member.effort },
        { availableProviders: this._probeProviders(), excludedProviders: excluded },
      );

      if (nextRoute) {
        this._autoFailoverCounts.set(failoverKey, priorFailovers + 1);
        const toRoute = `${nextRoute.provider}/${nextRoute.model}${nextRoute.effort ? ` (${nextRoute.effort})` : ""}`;
        const costNote =
          nextRoute.costDelta === "higher"
            ? `HIGHER cost tier (${nextRoute.fromCostTier} -> ${nextRoute.costTier})`
            : nextRoute.costDelta === "lower"
              ? `lower cost tier (${nextRoute.fromCostTier} -> ${nextRoute.costTier})`
              : `same cost tier (${nextRoute.costTier})`;
        const fixHint = errorInfo.fixCommand
          ? ` Action required: run \`${errorInfo.fixCommand}\` to restore ${member.provider}.`
          : "";

        const alertMsg = `${member.provider} failed for @${memberName} (${code}: ${errMsg.slice(0, 140)}). Auto-rerouted to ${toRoute} [${costNote}].${fixHint}`;
        this._recordProviderAlert(swarmId, {
          severity: "critical",
          kind: code,
          provider: member.provider,
          member: memberName,
          message: alertMsg,
          fix_command: errorInfo.fixCommand || "",
          from_route: fromRoute,
          to_route: toRoute,
          cost_delta: nextRoute.costDelta,
          auto_failed_over: true,
        });

        const failoverMeta = {
          from_provider: member.provider,
          from_model: member.model,
          from_effort: member.effort || "",
          to_provider: nextRoute.provider,
          to_model: nextRoute.model,
          to_effort: nextRoute.effort || "",
          from_cost_tier: nextRoute.fromCostTier,
          to_cost_tier: nextRoute.costTier,
          cost_delta: nextRoute.costDelta,
          reason: code,
          error: errMsg.slice(0, 240),
          fix_command: errorInfo.fixCommand || "",
          at: nowIso(),
        };

        this.switchModel(swarmId, memberName, {
          provider: nextRoute.provider,
          model: nextRoute.model,
          effort: nextRoute.effort,
          reason: `Auto-failover after ${code} on ${fromRoute}`,
          failoverMeta,
          wake: false,
        });

        // Post visible system notice on the board (non-waking, we re-enqueue member directly below).
        this.postMessage(swarmId, {
          agent: "system",
          text: `[alert] [failover] Provider issue on ${member.provider} for @${memberName} (${code}). Automatically rerouted ${fromRoute} -> ${toRoute} (${costNote}).${fixHint}`,
          channel: "main",
          tags: ["alert", "failover"],
          wake: false,
        });

        // Re-enqueue the switched member so it immediately executes with its unconsumed unread messages.
        this._enqueueMember(swarmId, memberName, 0);
        return;
      }
    }

    // No failover available (or pause policy / non-failover error): surface a loud alert & system post.
    if (failoverPolicy === "pause" && errorInfo.failoverEligible) {
      const pausedState = this._updateState(swarmId, (s) => {
        const m = s.members[memberName];
        if (m && !m.killed) {
          m.status = "paused";
          m.pause_reason = "provider_error";
        }
      });
      this._emitUpdate(swarmId, "member", {
        member: pausedState.members[memberName],
        state: pausedState,
      });
    }

    const shouldAlert =
      ["auth_expired", "quota_exhausted", "cli_missing", "cli_arg_error", "model_invalid", "empty_reply"].includes(code);
    if (shouldAlert) {
      const fixHint = errorInfo.fixCommand
        ? ` Fix: \`${errorInfo.fixCommand}\`.`
        : "";
      this._recordProviderAlert(swarmId, {
        severity: errorInfo.severity || "critical",
        kind: code,
        provider: member.provider,
        member: memberName,
        message: `${member.provider} failed for @${memberName} (${code}): ${errMsg.slice(0, 180)}.${fixHint}`,
        fix_command: errorInfo.fixCommand || "",
        from_route: fromRoute,
        to_route: "",
        cost_delta: "",
        auto_failed_over: false,
      });
    }

    this.postMessage(swarmId, {
      agent: "system",
      text: `[alert] @${memberName} (${fromRoute}) turn failed (${code}): ${errMsg.slice(0, 220)}.${errorInfo.fixCommand ? ` Fix: \`${errorInfo.fixCommand}\`.` : " Use Retry or Switch Model to resume."}`,
      channel: "main",
      tags: ["alert"],
      wake: false,
    });
  }

  async _runMemberTurn(swarmId, memberName) {
    const runKey = `${swarmId}:${memberName}`;
    const controller = new AbortController();
    const startedAt = Date.now();
    const runEntry = {
      controller,
      swarmId,
      name: memberName,
      startedAt,
      aborted: false,
    };
    this._activeRuns.set(runKey, runEntry);

    let targetReadSeq = 0;
    let prompt = "";
    let turnParams = null;
    let turnSucceeded = false;
    let phaseBatch = null;

    try {
      const state = this.store.loadMembers(swarmId);
      const member = state?.members?.[memberName];
      if (!state || !member || member.killed || state.paused) {
        return;
      }

      const prevReadSeq = Number(member.last_read_seq) || 0;
      const providerConfig = this._readProviderSettings().configured.find(({ id }) => id === member.provider);
      const wakeSeq = this._memberWakeSeq.get(runKey) || 0;
      phaseBatch = state.phase ? this._readPhaseBatch(swarmId, state, member) : null;
      let board = phaseBatch || this.store.readBoard(swarmId, {
        since: prevReadSeq,
        limit: 200,
        tail: false,
        includePagination: true,
      });
      // If a wake arrived beyond the first 200-message page (e.g. #206), pull the trailing
      // 200 unread messages so the actual triggering wake is never stranded behind old chatter,
      // while preserving kickoff #1 if this is the worker's first unread window.
      let kickoffMsg = null;
      if (!phaseBatch && board.has_more && wakeSeq > (board.messages.at(-1)?.seq ?? 0)) {
        board = this.store.readBoard(swarmId, {
          since: prevReadSeq,
          limit: 200,
          tail: true,
          includePagination: true,
        });
        if (prevReadSeq === 0 && (board.messages[0]?.seq ?? 0) > 1) {
          const firstBoard = this.store.readBoard(swarmId, { since: 0, limit: 1, tail: false });
          const first = firstBoard.messages[0];
          if (first && first.agent !== memberName) {
            kickoffMsg = first;
          }
        }
      }
      // Advance cursor ONLY over delivered records up to the end of this fetched window.
      targetReadSeq = board.messages.length > 0
        ? board.messages[board.messages.length - 1].seq
        : prevReadSeq;
      // Native providers keep their own messages in the resumed session.
      let unreadForMember = board.messages.filter(
        (msg) => phaseBatch || providerConfig || msg.agent !== memberName,
      );
      if (kickoffMsg && !unreadForMember.some((m) => m.seq === kickoffMsg.seq)) {
        unreadForMember = [kickoffMsg, ...unreadForMember];
      }
      // If a mid-swarm failover reset session_id, inject a compact recap of recent prior posts
      // immediately preceding prevReadSeq (works even past 2,000 posts).
      if (!phaseBatch && (providerConfig || member.failover) && !member.session_id && prevReadSeq > 0) {
        const recap = typeof this.store.readBoardBefore === "function"
          ? this.store.readBoardBefore(swarmId, prevReadSeq, providerConfig ? 10 : 4)
          : this.store.readBoard(swarmId, { since: 0, limit: 2000, tail: true }).messages
              .filter((msg) => msg.seq <= prevReadSeq && msg.agent !== "system")
              .slice(-4);
        if (recap.length > 0) {
          unreadForMember = [...recap, ...unreadForMember];
        }
      }
      prompt = this._buildWorkerPrompt(state, member, unreadForMember, {
        preserveFirst: prevReadSeq === 0 || Boolean(kickoffMsg),
        omitWorkspace: providerConfig?.type === "openai",
        phaseBatch,
      });
      if (phaseBatch) targetReadSeq = Math.max(prevReadSeq, ...phaseBatch.delivered);
      turnParams = {
        provider: member.provider,
        model: member.model,
        effort: member.effort || "",
        mode: member.mode || "write",
        cwd: member.cwd || state.cwd,
        sessionId: member.session_id || null,
        homeDir: this.homeDir,
        allowMcp: member.allow_mcp ?? [],
      };
      const effectiveTimeoutMs = Number(state.turn_timeout_ms) || this.turnTimeoutMs;
      const effectiveInactivityMs = Number(state.inactivity_timeout_ms) || this.inactivityTimeoutMs;

      const workingState = this._updateState(swarmId, (s) => {
        const m = s.members[memberName];
        if (!m || m.killed) return;
        m.status = "working";
        m.activity = "Starting turn...";
        m.interrupted_reason = "";
        m.interrupted_at = null;
        m.last_error = "";
        m.last_error_code = "";
        s.status = "running";
      });

      this.store.appendEvent(swarmId, {
        ts: nowIso(),
        type: "turn_started",
        member: memberName,
        summary: `${memberName} started turn #${(Number(workingState.members[memberName].board_turns ?? workingState.members[memberName].turns) || 0) + 1}`,
        detail: `${turnParams.provider}/${turnParams.model}`,
      });
      this._emitUpdate(swarmId, "member", {
        member: workingState.members[memberName],
        state: workingState,
      });

      const localActivityLog = [...(workingState.members[memberName].activity_log || [])];
      const onActivity = (act = {}) => {
        if (controller.signal.aborted) return;
        const entry = {
          ts: nowIso(),
          kind: String(act.kind || "tool"),
          summary: String(act.summary || act.detail || "Working...").slice(0, 240),
        };
        localActivityLog.push(entry);
        if (localActivityLog.length > 20) localActivityLog.shift();

        const now = Date.now();
        const lastWrite = this._lastActivityWrite.get(runKey) || 0;
        if (now - lastWrite >= ACTIVITY_DISK_THROTTLE_MS) {
          this._lastActivityWrite.set(runKey, now);
          try {
            this._updateState(swarmId, (st) => {
              const m = st.members[memberName];
              if (!m || m.killed || m.status !== "working") return;
              m.activity = entry.summary;
              m.activity_log = [...localActivityLog];
            });
          } catch {
            return;
          }
        }
        this.store.appendEvent(swarmId, {
          ts: entry.ts,
          type: "activity",
          member: memberName,
          summary: entry.summary,
          detail: entry.kind,
        });
        this._emitUpdate(swarmId, "activity", {
          member: memberName,
          entry,
          activity: entry.summary,
          activity_log: [...localActivityLog],
        });
      };

      const result = await this._runProviderTurn({
        ...turnParams,
        prompt,
        timeoutMs: effectiveTimeoutMs,
        inactivityTimeoutMs: effectiveInactivityMs,
        signal: controller.signal,
        onActivity,
      });

      const elapsedMs = Date.now() - startedAt;
      const tokens = result?.tokens || {};
      const wallDelta = Number(result?.wallMs) || elapsedMs;

      if (controller.signal.aborted) {
        // Preserve already-captured tokens, wall time, and provider steps from cancelled runs.
        const cancelledSteps = Math.max(0, Number(result?.turns) || 0);
        try {
          this._updateState(swarmId, (s) => {
            const m = s.members[memberName];
            if (!m) return;
            m.provider_steps = (Number(m.provider_steps) || 0) + cancelledSteps;
            m.wall_ms = (Number(m.wall_ms) || 0) + wallDelta;
            m.tokens = m.tokens || { input: 0, cache_read: 0, output: 0 };
            m.tokens.input = (Number(m.tokens.input) || 0) + (Number(tokens.input) || 0);
            m.tokens.cache_read = (Number(m.tokens.cache_read) || 0) + (Number(tokens.cache_read) || 0);
            m.tokens.output = (Number(m.tokens.output) || 0) + (Number(tokens.output) || 0);
            m.provider_usage = m.provider_usage && typeof m.provider_usage === "object" ? m.provider_usage : {};
            const pUsage = m.provider_usage[turnParams.provider] || {
              board_turns: 0, provider_steps: 0, input: 0, cache_read: 0, output: 0, wall_ms: 0,
            };
            pUsage.provider_steps += cancelledSteps;
            pUsage.input += Number(tokens.input) || 0;
            pUsage.cache_read += Number(tokens.cache_read) || 0;
            pUsage.output += Number(tokens.output) || 0;
            pUsage.wall_ms += wallDelta;
            m.provider_usage[turnParams.provider] = pUsage;
          });
        } catch {
          // ignore if swarm removed
        }
        return;
      }

      const ok = Boolean(result?.ok);
      turnSucceeded = ok;
      const replyText = String(result?.text || "").trim();
      const isNoop = ok && isNoopReply(replyText);
      const providerSteps = Math.max(1, Number(result?.turns) || 1);

      if (ok) {
        this._autoFailoverCounts.delete(runKey);
        this._providerHealth.set(turnParams.provider, {
          status: "ok",
          code: "none",
          message: "",
          fix_command: PROVIDER_FIX_COMMANDS[turnParams.provider] || "",
          updated_at: nowIso(),
        });
      }

      const updatedState = this._updateState(swarmId, (s) => {
        const m = s.members[memberName];
        if (!m) return;
        if (ok && result?.sessionId) {
          m.session_id = result.sessionId;
        }
        // Count board dispatches separately from CLI-internal tool-call steps.
        // Silent [noop] skips advance the cursor cleanly without consuming a board round.
        const countsAsBoardTurn = ok && !isNoop;
        const nextBoardTurns = (Number(m.board_turns ?? m.turns) || 0) + (countsAsBoardTurn ? 1 : 0);
        m.board_turns = nextBoardTurns;
        m.turns = nextBoardTurns;
        m.provider_steps = (Number(m.provider_steps) || 0) + providerSteps;
        m.wall_ms = (Number(m.wall_ms) || 0) + wallDelta;
        m.activity_log = [...localActivityLog];

        m.tokens = m.tokens || { input: 0, cache_read: 0, output: 0 };
        m.tokens.input = (Number(m.tokens.input) || 0) + (Number(tokens.input) || 0);
        m.tokens.cache_read =
          (Number(m.tokens.cache_read) || 0) + (Number(tokens.cache_read) || 0);
        m.tokens.output =
          (Number(m.tokens.output) || 0) + (Number(tokens.output) || 0);

        // Attribute usage to the provider that actually executed this turn.
        m.provider_usage = m.provider_usage && typeof m.provider_usage === "object"
          ? m.provider_usage
          : {};
        const pUsage = m.provider_usage[turnParams.provider] || {
          board_turns: 0,
          provider_steps: 0,
          input: 0,
          cache_read: 0,
          output: 0,
          wall_ms: 0,
        };
        pUsage.board_turns += countsAsBoardTurn ? 1 : 0;
        pUsage.provider_steps += providerSteps;
        pUsage.input += Number(tokens.input) || 0;
        pUsage.cache_read += Number(tokens.cache_read) || 0;
        pUsage.output += Number(tokens.output) || 0;
        pUsage.wall_ms += wallDelta;
        m.provider_usage[turnParams.provider] = pUsage;

        // CRITICAL FIX: Only advance last_read_seq on success, and ONLY to targetReadSeq
        // (never past intervening peer messages that arrived while we were working).
        if (ok) {
          m.last_read_seq = Math.max(Number(m.last_read_seq) || 0, targetReadSeq);
          if (phaseBatch) {
            m.delivered_seqs = [...new Set([...(m.delivered_seqs || []), ...phaseBatch.delivered])];
            m.phase_recap_pending = false;
            m.phase_post_offsets = phaseBatch.offsets;
          }
        }

        m.activity = "";
        if (!m.killed) {
          if (ok) {
            m.status = s.paused ? "paused" : "waiting";
            m.pause_reason = "";
            m.last_error = "";
            m.last_error_code = "";
          } else {
            m.errors = (Number(m.errors) || 0) + 1;
            m.last_error = String(
              result?.error || `Provider exited with code ${result?.rc ?? -1}`,
            );
            m.last_error_code = String(result?.errorCode || "provider_error");
            m.status = "error";
          }
        }
      });

      const updatedMember = updatedState.members[memberName];
      const providerTotals = computeProviderTotals(updatedState);
      this._emitUpdate(swarmId, "member", {
        member: updatedMember,
        state: updatedState,
        providerTotals,
      });

      // Optional token-budget guardrail (counts non-cached input + output tokens).
      // Check BEFORE postMessage so the already-paid reply is preserved without waking new peers.
      let budgetTriggered = false;
      let billableTokens = 0;
      if (
        Number(updatedState.budget_tokens) > 0 &&
        !updatedState.paused &&
        updatedState.status !== "completed"
      ) {
        billableTokens = Object.values(providerTotals).reduce(
          (acc, p) => acc + (Number(p.non_cached) || 0) + (Number(p.output) || 0),
          0,
        );
        if (billableTokens >= Number(updatedState.budget_tokens)) {
          budgetTriggered = true;
          this._queues.set(swarmId, []);
          this._pendingRequeue.delete(swarmId);
          this._clearDebouncedWakesForSwarm(swarmId);
          const pausedForBudget = this._updateState(swarmId, (s) => {
            s.paused = true;
            s.status = "paused";
          });
          this.store.appendEvent(swarmId, {
            ts: nowIso(),
            type: "budget_exceeded",
            member: "coordinator",
            summary: `Token budget reached (${billableTokens} >= ${updatedState.budget_tokens} non-cached+output tokens); swarm paused`,
            detail: "",
          });
          this._emitUpdate(swarmId, "status", {
            status: pausedForBudget.status,
            reason: "budget_exceeded",
            state: pausedForBudget,
          });
        }
      }

      if (isNoop && !updatedMember.killed) {
        this.store.appendEvent(swarmId, {
          ts: nowIso(),
          type: "turn_skipped",
          member: memberName,
          summary: `${memberName} skipped redundant turn (${replyText.slice(0, 80)})`,
          detail: `Cursor advanced to #${targetReadSeq}`,
        });
      } else if (ok && replyText && !updatedMember.killed) {
        // Even if swarm paused mid-turn or hit budget, preserve the paid reply text without waking peers.
        this.postMessage(swarmId, {
          agent: memberName,
          text: replyText,
          channel: "main",
          wake: !updatedState.paused && !budgetTriggered,
          answeredUpToSeq: targetReadSeq,
        });
      } else if (!ok) {
        this.store.appendEvent(swarmId, {
          ts: nowIso(),
          type: "turn_error",
          member: memberName,
          summary: `${memberName} error: ${updatedMember.last_error.slice(0, 160)}`,
          detail: updatedMember.last_error,
        });
        this._emitUpdate(swarmId, "activity", {
          member: memberName,
          entry: {
            ts: nowIso(),
            kind: "error",
            summary: updatedMember.last_error,
          },
          activity: "",
          activity_log: updatedMember.activity_log || [],
        });

        if (!budgetTriggered) this._handleTurnFailure(swarmId, memberName, updatedState, updatedMember, result);
      }

      if (budgetTriggered) {
        this.postMessage(swarmId, {
          agent: "system",
          text: `[alert] Token budget guardrail reached (${billableTokens.toLocaleString()} >= ${Number(updatedState.budget_tokens).toLocaleString()} non-cached+output tokens). Swarm paused cleanly.`,
          channel: "main",
          tags: ["alert"],
          wake: false,
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const errMsg = err instanceof Error ? err.message : String(err);
        try {
          const updatedState = this._updateState(swarmId, (s) => {
            const m = s.members[memberName];
            if (!m || m.killed) return;
            m.errors = (Number(m.errors) || 0) + 1;
            m.last_error = errMsg;
            m.last_error_code = "exception";
            m.activity = "";
            m.status = "error";
          });
          this.store.appendEvent(swarmId, {
            ts: nowIso(),
            type: "turn_error",
            member: memberName,
            summary: `${memberName} threw error: ${errMsg.slice(0, 160)}`,
            detail: errMsg,
          });
          this._emitUpdate(swarmId, "member", {
            member: updatedState.members[memberName],
            state: updatedState,
          });
        } catch {
          // Swarm may have been removed concurrently
        }
      }
    } finally {
      this._lastActivityWrite.delete(runKey);
      if (this._activeRuns.get(runKey) === runEntry) {
        this._activeRuns.delete(runKey);
      }
      const requeueSet = this._pendingRequeue.get(swarmId);
      const pendingWakeSeq = this._memberWakeSeq.get(runKey) || 0;
      const needsWakeCatchup = turnSucceeded && (phaseBatch ? phaseBatch.has_more : pendingWakeSeq > targetReadSeq);
      if (turnSucceeded && pendingWakeSeq <= targetReadSeq) {
        this._memberWakeSeq.delete(runKey);
      }
      if ((requeueSet && requeueSet.has(memberName)) || needsWakeCatchup) {
        requeueSet?.delete(memberName);
        const latest = this.store.loadMembers(swarmId);
        const m = latest?.members?.[memberName];
        if (
          latest &&
          !latest.paused &&
          latest.status !== "completed" &&
          m &&
          !m.killed &&
          m.status !== "paused"
        ) {
          this._enqueueMember(swarmId, memberName, needsWakeCatchup ? pendingWakeSeq : 0);
        }
      }
      this._drainQueue(swarmId);
      // If no active runs or normal queue entries remain, flush any waiting debounced synthesizer
      // immediately so it doesn't sit idle waiting out its timer after all peers finish!
      if (
        this._countActiveRunsForSwarm(swarmId) === 0 &&
        (this._queues.get(swarmId) || []).length === 0 &&
        this._countDebouncedWakesForSwarm(swarmId) > 0
      ) {
        const flushed = this._flushDebouncedWakesForSwarm(swarmId);
        if (flushed > 0) {
          this._drainQueue(swarmId);
        }
      }
      if (this._isSwarmIdle(swarmId)) {
        this.emit("idle", swarmId);
      }
    }
  }
}
