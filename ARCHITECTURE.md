# AgoraCode Cross-Swarm Architecture & Shared Module Contract

Zero-dependency Node.js 20+ ESM package (`"type": "module"`). Runs on Windows, macOS, and Linux with `node:http`, `node:child_process`, `node:fs`, `node:crypto`, and `node:test`.

## Data Root
Default: `process.env.CROSS_SWARM_HOME || path.join(os.homedir(), ".cross-swarm")`
Each swarm lives in `<HOME>/swarms/<swarm_id>/`:
- `members.json`:
  ```json
  {
    "id": "sw-...",
    "title": "Build Escrow Engine",
    "goal": { "title": "Harden signed escrow engine", "line": "Sol builds, Fable attacks, Neon verifies." },
    "pattern": "maker_breaker",
    "cwd": "C:/path/to/repo",
    "status": "running",
    "created_at": "2026-12-12T08:00:00Z",
    "updated_at": "2026-12-12T08:01:00Z",
    "max_rounds": 12,
    "max_concurrent": 3,
    "paused": false,
    "channels": { "main": { "topic": "Whole-swarm coordination", "archived": false } },
    "threads": [{ "id": "t-core", "title": "Core Engine", "goal": "Implement and harden engine", "members": ["sol", "fable"] }],
    "members": {
      "coordinator": {
        "name": "coordinator", "provider": "human", "model": "user", "effort": "", "role": "coordinator",
        "mode": "read", "status": "waiting", "activity": "", "activity_log": [], "session_id": null,
        "cwd": "", "worktree": null, "branch": null, "channels": ["main"],
        "last_read_seq": 0, "turns": 0, "posts": 0, "errors": 0, "last_error": "",
        "tokens": { "input": 0, "cache_read": 0, "output": 0 }, "wall_ms": 0, "killed": false
      }
    }
  }
  ```
- `board.jsonl`: one JSON object per line:
  `{"seq":1,"agent":"coordinator","channel":"main","text":"@sol ...","time":"2026-12-12T08:00:01Z","mentions":["sol"],"all":false,"channel_mentions":[],"tags":["brief"]}`
- `events.jsonl`: fine-grained live stream log (`{"ts","type","member","summary","detail"}`) for UI activity shimmer & audit.

---

## Module 1 — `src/board.mjs` (Owned by Worker 1: Sol)
Exports:
- `defaultHome() -> string`
- `extractMentions(text: string, memberNames: string[], channelNames?: string[]) -> { mentions: string[], all: boolean, channelMentions: string[], tags: string[] }`
  - Case-insensitive word-boundary `@name`, `@all`, `@#channel`, plus bracket tags (`[done]`, `[checkpoint]`, `[stall]`, `[pass_clean]`, `[blocked]`).
- `SwarmStore`:
  - `constructor(homeDir = defaultHome())`
  - `listSwarms() -> Array<{ id, title, status, pattern, phase, bakeoff, idle, cwd, member_count, post_count, alert_count, created_at, updated_at }>` (sorted newest `updated_at` first)
  - `createSwarm({ id?, title, goal?, pattern?, cwd, max_rounds?, max_concurrent?, threads?, members? }) -> state`
  - `loadMembers(swarmId) -> state | null`
  - `saveMembers(swarmId, state) -> void` (atomic write via `.tmp` + rename)
  - `appendMessage(swarmId, { agent, text, channel = "main", tags? }) -> message` (per-swarm on-disk lockfile serializing cross-process `seq` assignment and idempotency checks, computes `mentions`/`all`/`channel_mentions`, persists to `board.jsonl`, updates `updated_at` & member `posts` count)
  - `readBoard(swarmId, { since = 0, channel = null, limit = 500 } = {}) -> { head: number, messages: Array }`
  - `appendEvent(swarmId, event) -> event` (appends to `events.jsonl`)
  - `readEvents(swarmId, { limit = 200 } = {}) -> Array`
  - `computeGraph(state, messages) -> { nodes: Array, edges: Array<{ from, to, count, direct, viaAll }> }`
  - `computeProviderTotals(state) -> Record<string, { provider, members, turns, input, cache_read, output, non_cached, wall_ms }>`

## Module 2 — `src/worktrees.mjs` & `src/bakeoff.mjs`
Exports:
- Resolves `git` once to an absolute path from absolute `PATH` directories (never CWD) and passes `-c core.fsmonitor= -c core.hooksPath=` when operating in candidate worktrees after verifying `.git` points to the registered gitdir.
- `isGitRepo(cwd: string) -> boolean`
- `prepareWorkspace({ cwd, swarmId, memberName, isolation, baseSha, freshPath, failClosed })` returns the resolved base SHA and, for detached worktrees, an attempt ID. Bake-offs require a fresh worktree for each contestant at the clean main checkout's HEAD.
- Per-swarm lockfile (`wx` with PID/timestamp stale-lock reclaim) serializes `evaluateBakeoff`, `applyBakeoffWinner`, and `gcWorktrees`.
- **Clean-room replay (`src/bakeoff.mjs`):** `evaluateBakeoff` and `applyBakeoffWinner` extract a fresh detached worktree at `base_sha` in a random OS `tmpdir()` outside `worktrees/`, apply the candidate's captured patch bytes, restore frozen test files (plus auto-frozen standard test-runner configs when present) from `base_sha`, run `check_command` and/or `adversarial_command` under a minimal allowlisted environment with a rolling tail output buffer, verify patch digests fresh from bytes, and remove the temp replay tree in `finally`.
- Blind reports emit opaque per-attempt `blind_token` identifiers (hiding `attempt_id`, member names, and worktree paths) while preserving `mixed_model` flags; `applyBakeoffWinner` accepts either `attempt_id` or `blind_token`.
- Unevaluated/unapplied Bake-Offs are protected from plain `gcWorktrees()` unless explicitly targeted with `swarm_id` + `force: true`.
- `removeWorktree({ repoCwd, worktree, force })` requires an absolute, registered, detached worktree under the managed root. Force permits dirty removal after the GC archive step and marks manually deleted/pruned worktrees `cleaned_up_at`.

## Module 3 — `src/runners.mjs` (Owned by Worker 1: Sol)
Pluggable provider adapter registry (subscription-only; strips API key env vars `OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `ANTIGRAVITY_API_KEY`).
Exports:
- `PROVIDER_CATALOG`: array of supported routes with `{ provider, tier, label, model, effort, badgeColor }`:
  - `agy`: `neon-high` (`gemini-4-neon-high`), `neon-xhigh` (`gemini-4-neon-xhigh`), `neon-medium` (`gemini-4-neon-medium`), `hydrogen` (`gemini-4-hydrogen-medium`), `opus-overflow` (`claude-opus-5-5-high`)
  - `codex`: `sol-high` (`gpt-6.2-sol`, `high`), `sol-xhigh` (`gpt-6.2-sol`, `xhigh`), `sol-max` (`gpt-6.2-sol`, `max`), `sol-medium` (`gpt-6.2-sol`, `medium`), `astra-xhigh` (`gpt-6.3-astra`, `xhigh`)
  - `claude`: `sonnet-high` (`claude-sonnet-5-5`, `high`), `opus-low` / `opus-medium` / `opus-high` / `opus-xhigh` / `opus-max` (`claude-opus-5-6`), `fable-high` (`claude-fable-5-2`, `high`), `fable-xhigh` (`claude-fable-5-2`, `xhigh`)
  - `mock`: `sim` (`mock-sim-1`, ``) — deterministic fast simulator for tests & demo mode!
- `registerProvider(name, adapter)` — allows adding any future LLM CLI adapter without changing engine/UI code.
- `probeProviders() -> Record<string, { available: boolean, bin: string }>`
- `runProviderTurn({ provider, model, effort, mode = "write", cwd, prompt, sessionId = null, timeoutMs = 420000, signal, onActivity }) -> Promise<{ ok, rc, sessionId, text, tokens: { input, cache_read, output }, turns, wallMs, error }>`
  - Live `onActivity({ kind, summary })` callback fired as JSONL / `stream-json` events arrive!
  - Uses verified flags:
    - `codex` takes the prompt on stdin. It selects the worker's sandbox mode, skips user configuration, disables apps and plugins, and passes allowlisted MCP server options with `-c`.
    - `claude` takes the prompt on stdin. It selects `acceptEdits` or `plan`, loads a temporary strict MCP config, and passes `--allowedTools` for approved `mcp__<id>__*` profiles in both write mode and read mode (for `read_safe: true` profiles). The runner removes the temp config even on failure.
    - `agy`: `<agy.exe> --model <model> --mode accept-edits|plan --output-format stream-json [--resume <sessionId>] -p <prompt>` (cwd set via `spawn` options).
    - `mock`: simulates realistic multi-step tool activity (`Reading spec`, `Editing module`, `Running tests`), emits `onActivity`, returns realistic `@mention` replies (including Maker <-> Breaker ping-pong and `[done]`).
  - Supports cancellation via `AbortSignal` (`signal`) cleanly terminating the child process tree on Windows.
  - Worker launches carry `CROSS_SWARM_DEPTH=1`. Named MCP servers receive the same marker. Model switches and automatic failover revalidate profile compatibility before dispatch.

---

## Module 4 — `src/planner.mjs` & `src/swarm_engine.mjs` (Owned by Worker 2: Neon)
- `src/planner.mjs`:
  - `PATTERNS`: `focused`, `maker_breaker`, `review_panel`, `full_swarm`, `custom`
  - `recommendPattern(taskDescription, options) -> { pattern, rationale, members: Array<{ name, provider, model, effort, role, mode, isolation, brief }> }`
- `src/swarm_engine.mjs` (`SwarmEngine extends EventEmitter`):
  - Wraps `SwarmStore`, `runners`, `worktrees`, `planner`.
  - Methods: `listSwarms()`, `getSnapshot(swarmId)`, `createSwarm(opts)`, `addMember(swarmId, spec)`, `killMember(swarmId, name)`, `switchModel(swarmId, name, { provider, model, effort })`, `postMessage(swarmId, { agent, text, channel })`, `pauseSwarm(swarmId)`, `resumeSwarm(swarmId)`, `stopMember(swarmId, name)`, `seedDemoSwarm()`.
  - Automatic P2P `@mention` wakeup queue:
    - Any post addressing `@member` (or `@all` / `@#channel`) queues that member if alive and not paused.
    - Respects `max_concurrent`, `max_rounds`, and `[done]` / `[pass_clean]` stop signals.
    - Builds each worker's turn prompt from unread board posts since `last_read_seq` + clear P2P posting instructions (`@name` to hand off to peers, `[done]` when finished).
    - Sealed workers receive the kickoff and their own posts. Reveal queues each worker's previously hidden posts in board order using a per-member set of delivered sequences. The runner defers posts that do not fit and sends a single oversized post in ordered fragments.
    - The engine checks `budget_tokens` after each turn using reported non-cached input and output. Turns already in flight may take usage past the threshold.
    - Emits `"update"` SSE events (`{ swarmId, type, payload }`) on every post, member status change, live activity tick, and token update!

## Module 5 — `src/server.mjs`, `src/mcp_server.mjs`, `src/cli.mjs`
- `src/server.mjs` (HTTP + SSE server, binds `127.0.0.1` only; writes `daemon.json` atomically via temp file + rename):
  - `GET /` and static assets from `ui/` (`index.html`, `styles.css`, `app.js`, `graph.js`)
  - `GET /api/health` -> `{ ok, pid, uptime_s, home_hash?, proof? }`
  - `GET /api/meta` -> `{ providers (with per-provider capabilities), catalog, patterns, homeDir, active_alerts, worker_mcp_profiles }`
  - `GET /api/providers` & `GET /api/custom-providers` -> `{ providers (with capabilities), catalog, configured, config_error, worker_mcp_profiles }`
  - `POST /api/custom-providers`, `PUT/DELETE /api/custom-providers/:id`, `POST /api/custom-providers/:id/test`
  - `GET /api/swarms` -> `{ swarms: [{ id, title, status, pattern, phase, bakeoff, idle, ... }], provider_alerts }`
  - `POST /api/swarms` -> create standard or sealed (`sealed: true`) swarm -> `201 { swarm }`
  - `POST /api/bakeoffs` -> create isolated Worktree Bake-Off (`{ title, goal, cwd, initial_brief, members, check_command, adversarial_command, frozen_test_paths, timeout_ms, max_rounds, max_concurrent, budget_tokens, compact_packets, auto_start }`, defaults `failover_policy: "pause"`) -> `201 { swarm }`
  - `POST /api/swarms/demo` -> creates & runs a live simulated `mock` cross-model Maker ↔ Breaker demo swarm -> `201 { swarm }`
  - `GET /api/swarms/:id` -> `{ state, messages, idle, queue_length, bakeoff_report, head, cursor, has_more, graph, events, providerTotals, provider_alerts }`
  - `GET /api/swarms/:id/stream` -> `text/event-stream` SSE pushing live `snapshot`, `message`, `activity`, `member`, `status`, and `alert` events
  - `GET /api/swarms/:id/wait` -> long-poll wait with `detail=delta|compact|full`
  - `POST /api/swarms/:id/messages` -> `{ agent = "coordinator", text, channel = "main", idempotency_key? }` -> `201 { message }`
  - `POST /api/swarms/:id/members` -> add member (including optional `allow_mcp` for Claude/Codex) -> `201 { member }`
  - `PATCH /api/swarms/:id/members/:name` -> `{ action: "kill"|"stop"|"retry"|"switch_model", provider?, model?, effort? }` -> `{ member }`
  - `POST /api/swarms/:id/control` -> `{ action: "pause"|"resume"|"title"|"extend_rounds"|"ack_alert"|"complete", ... }` -> `{ state }`
  - `POST /api/swarms/:id/reveal` -> `{ caller?: string }` unseals peer posts, records caller on `swarm_revealed`, drains queue -> `{ swarm }`
  - `POST /api/swarms/:id/bakeoff/evaluate` -> runs clean-room replay evaluation -> `{ report }`
  - `GET /api/swarms/:id/bakeoff?anonymize=true|false` -> returns `{ report }` (with opaque `blind_token` when anonymized, plus `lineage`, `mixed_model`, `check_result`, `patch_verified`, `patch`, `diff_stat`)
  - `POST /api/swarms/:id/bakeoff/apply` -> accepts `{ attempt_id }` or `{ blind_token }`, runs clean-room replay verification before `git apply --3way` -> `{ applied, report }`
  - `POST /api/gc` -> `{ swarm_id?: string, force?: boolean }` archives and reclaims managed detached worktrees -> `{ results, summary }`
  - `GET /api/swarms/:id/raw` -> `{ members, board, events }`
- `src/mcp_server.mjs`:
  - Zero-dependency stdio JSON-RPC 2.0 MCP server exposing: `xswarm_list`, `xswarm_create` (with `sealed` and `failover_policy`), `xswarm_post`, `xswarm_read`, `xswarm_wait`, `xswarm_add_member` (with `allow_mcp`), `xswarm_control` (including `"reveal"`), `xswarm_providers`, `xswarm_bakeoff` (`create`/`evaluate`/`report`/`apply`), and `xswarm_gc` — all mutating tools guarded by `assertTopLevel`.
- `src/cli.mjs`:
  - `run` accepts a JSON spec or `--goal` (with `--pattern`, `--team`, `--sealed`, `--budget-tokens`, `--allow-mcp`, `--compact`, `--watch`, `--jsonl`, `--open`, `--no-daemon`), reuses a verified daemon, and hosts locally when needed. `attach <id> [--since <n>] [--follow] [--jsonl]` streams stored messages and follows the cursor. `reveal <id>` unseals a sealed swarm. `bakeoff <id> [--evaluate | --apply <id|token>] [--anonymize] [--json]` evaluates, inspects, or applies a verified winning patch. `gc [--swarm <id>] [--force] [--json]` archives and collects managed worktrees. `health` probes via `resolveLiveDaemon`.
  - Daemon mutations use the control token or same-origin browser checks. Local reads remain available to the operator's OS user. See [Security Policy](SECURITY.md) for the scope of sealing and the checkout tripwire.

---

## Module 6 — Visual Board UI (`ui/`)
Files: `ui/index.html`, `ui/styles.css`, `ui/app.js`, `ui/graph.js`.
- **Zero external CDNs or network fetches** (100% offline-capable for embedded sidecar iframes and localhost Chrome).
- **Dual-surface theming:** Automatically inherits host CSS custom properties (`--background`, `--foreground`, `--card`, `--border`, `--primary`, `--muted-foreground`) when embedded, and provides refined dark/light themes + toggle button standalone.
- **Responsive from `360px` sidecar pane up to `1600px+` ultrawide desktop.**
- **All 5 tabs wired live to `/api/*` and `/api/swarms/:id/stream` (SSE with automatic reconnect + polling fallback):**
  1. **Overview**: Goal hero card with **Sealed / Revealed / Bake-Off** pills, **Reveal** confirmation flow, **Blind Mode** toggle, stuck-queue stall alert banner with **Retry / Reveal**, **Worktree Bake-Off Console** (contestants, model/failover lineage & `mixed_model` warning, diff stats, pass/fail/tamper verdicts, tripwire indicator, expandable blind diff preview, **Evaluate**, **Blind / Unblinded** toggle, **Apply Winner**), outcome threads, active workers with live shimmering tool activity, and quick composer with sealed-phase hint.
  2. **Board**: Grouped chat feed with provider color dots, **Blind Board** masking (`Candidate 1`, `Candidate 2`…), `@mention` pills, clickable `#seq` citation jump pills, search + member/channel filter chips, collapsible long posts, Follow-Latest toggle, and inline composer.
  3. **Members**: Rich member cards with provider + model/effort + `allow_mcp` badges, live status dot, real-time activity shimmer + expandable tool log, token/worktree stats, **Add Member** drawer (hidden on Bake-Offs, with chat-only read/inherit guardrails & `allow_mcp` profile checkboxes), **Cleanup Worktrees (GC)** drawer, plus **Switch Model** (locked on active Bake-Offs), **Stop**, **Retry**, and **Kill** actions.
  4. **Graph**: Interactive SVG `@mention` network (respecting Blind Mode) with provider-accented nodes, weighted curved directional arrows, live animated packet pulse on new posts, full **Timeline Replay** (Play/Pause, Step, Scrubber, Speed `1x`/`2x`/`4x`, Hide inactive, Expand `@all`), and **Export SVG** + **Export 2x PNG** (Canvas export, zero external libs).
  5. **Raw & Telemetry**: Provider breakdown table + copyable raw `members.json`, `board.jsonl`, and `events.jsonl`.
- **New Swarm Modal & Providers Drawer:** Launch Mode toggle (**Standard Swarm** / **Sealed Mode** / **Worktree Bake-Off**), `budget_tokens`, `failover_policy`, Bake-Off verification inputs (`check_command`, `adversarial_command`, `frozen_test_paths`, `timeout_ms`), capability badges (`Chat-Only` / `Write CLI` / `Bake-Off Ready` / `MCP Profiles`), automatic chat-only read/inherit locks and Bake-Off exclusion, and per-worker `allow_mcp` profile pickers.
