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
  - `listSwarms() -> Array<{ id, title, status, pattern, cwd, member_count, post_count, created_at, updated_at }>` (sorted newest `updated_at` first)
  - `createSwarm({ id?, title, goal?, pattern?, cwd, max_rounds?, max_concurrent?, threads?, members? }) -> state`
  - `loadMembers(swarmId) -> state | null`
  - `saveMembers(swarmId, state) -> void` (atomic write via `.tmp` + rename)
  - `appendMessage(swarmId, { agent, text, channel = "main", tags? }) -> message` (assigns monotonic `seq`, computes `mentions`/`all`/`channel_mentions`, persists to `board.jsonl`, updates `updated_at` & member `posts` count)
  - `readBoard(swarmId, { since = 0, channel = null, limit = 500 } = {}) -> { head: number, messages: Array }`
  - `appendEvent(swarmId, event) -> event` (appends to `events.jsonl`)
  - `readEvents(swarmId, { limit = 200 } = {}) -> Array`
  - `computeGraph(state, messages) -> { nodes: Array, edges: Array<{ from, to, count, direct, viaAll }> }`
  - `computeProviderTotals(state) -> Record<string, { provider, members, turns, input, cache_read, output, non_cached, wall_ms }>`

## Module 2 — `src/worktrees.mjs` (Owned by Worker 1: Sol)
Exports:
- `isGitRepo(cwd: string) -> boolean`
- `prepareWorkspace({ cwd, swarmId, memberName, isolation, baseSha, freshPath, failClosed })` returns the resolved base SHA and, for detached worktrees, an attempt ID. Bake-offs require a fresh worktree for each contestant at the clean main checkout's HEAD.
- The per-swarm manifest under `<HOME>/worktrees/<swarmId>/` records attempts, patch paths, evidence, and cleanup timestamps. GC persists the cleanup archive before asking Git to remove an attempt.
- Patch capture ignores the user's Git excludes file so that it includes files excluded only by that file. Evaluation checks for repository-ignored content before launching evidence and compares the candidate patch after the checks. GC retains ignored content unless the operator explicitly uses `--force`, which discards it after the archive is saved.
- `removeWorktree({ repoCwd, worktree, force })` requires an absolute, registered, detached worktree under the managed root. Force permits dirty removal after the GC archive step and preserves the same path checks.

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
    - `claude` takes the prompt on stdin. It selects `acceptEdits` or `plan`, loads a temporary strict MCP config, and adds approved MCP tool patterns to the write-mode tool list. The runner removes the temp config even on failure.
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

## Module 5 — `src/server.mjs`, `src/mcp_server.mjs`, `src/cli.mjs` (Owned by Worker 2: Neon)
- `src/server.mjs` (HTTP + SSE server, binds `127.0.0.1` only):
  - `GET /` and static assets from `ui/` (`index.html`, `styles.css`, `app.js`, `graph.js`)
  - `GET /api/meta` -> `{ providers, catalog, patterns, homeDir }`
  - `GET /api/swarms` -> `{ swarms: [...] }`
  - `POST /api/swarms` -> create swarm (body: `{ title, goal, cwd, pattern, task, members, max_rounds, max_concurrent, auto_start }`) -> `201 { swarm }`
  - `POST /api/swarms/demo` -> creates & runs a live simulated `mock` cross-model Maker ↔ Breaker demo swarm so the user can watch the UI in action immediately -> `201 { swarm }`
  - `GET /api/swarms/:id` -> `{ state, messages, graph, events, providerTotals }`
  - `GET /api/swarms/:id/stream` -> `text/event-stream` SSE pushing live `snapshot`, `message`, `activity`, `member`, `status` events!
  - `POST /api/swarms/:id/messages` -> `{ agent = "coordinator", text, channel = "main" }` -> `{ message }`
  - `POST /api/swarms/:id/members` -> add member -> `{ member }`
  - `PATCH /api/swarms/:id/members/:name` -> `{ action: "kill"|"stop"|"switch_model", provider?, model?, effort? }` -> `{ member }`
  - `POST /api/swarms/:id/control` -> `{ action: "pause"|"resume"|"title", title? }` -> `{ state }`
  - `GET /api/swarms/:id/raw` -> `{ members, board, events }`
- `src/mcp_server.mjs`:
  - Zero-dependency stdio JSON-RPC 2.0 MCP server exposing: `xswarm_list`, `xswarm_create`, `xswarm_post`, `xswarm_read`, `xswarm_wait`, `xswarm_add_member`, `xswarm_control`, `xswarm_providers`.
- `src/cli.mjs`:
  - `run` accepts a JSON spec or a goal, reuses a verified daemon, and hosts the run locally when needed. `attach --follow` streams stored messages then follows the cursor. `bakeoff` evaluates, reports, or applies an explicitly selected passing patch. `gc` archives and collects managed attempts.
  - Daemon mutations use the control token or same-origin browser checks. Local reads remain available to the operator's OS user. See [Security Policy](SECURITY.md) for the scope of sealing and the checkout tripwire.

---

## Module 6 — Premium UI (`ui/`, Owned by Worker 3: Fable)
Files: `ui/index.html`, `ui/styles.css`, `ui/app.js`, `ui/graph.js`.
- **Zero external CDNs or network fetches** (100% offline-capable for Antigravity Sidecar iframe + localhost Chrome!).
- **Dual-surface theming:** Automatically inherits Antigravity sidecar CSS custom properties (`--background`, `--foreground`, `--card`, `--border`, `--primary`, `--muted-foreground`) when embedded, and provides refined dark/light themes + toggle button when opened standalone in Chrome!
- **Responsive from `360px` Antigravity sidecar pane up to `1600px+` ultrawide desktop.**
- **All 5 tabs wired live to `/api/swarms`, `/api/swarms/:id`, `/api/swarms/:id/stream` (SSE with automatic reconnect + polling fallback), and all `POST`/`PATCH` controls:**
  1. **Overview**: Goal hero card, outcome threads, attention/stall/error banners, active workers with live shimmering tool activity, quick composer, and empty state with **"Launch New Swarm"** + **"Run Live Demo"** buttons.
  2. **Board**: Grouped chat feed with provider color dots (`Neon` emerald/cyan, `Sol` amber/gold, `Fable` violet/coral, `Astra` blue, `You` primary), `@mention` pills, clickable `#seq` citation jump pills, search + member/channel filter chips, collapsible long posts, Follow-Latest toggle, and inline composer with `@` quick-insert pills.
  3. **Members**: Rich member cards with provider + model/effort badge, live status dot, real-time activity shimmer + expandable recent tool log, turns/posts/tokens (`in`/`cache`/`out`)/worktree info, plus working **Switch Model**, **Stop**, and **Kill** actions.
  4. **Graph**: Interactive SVG `@mention` network with provider-accented nodes, weighted curved directional arrows, live animated packet pulse on new posts, full **Timeline Replay** (Play/Pause, Step, Scrubber, Speed `1x`/`2x`/`4x`, Hide inactive, Expand `@all`), and **Export SVG** + **Export Animated WebM/GIF** (Canvas frame export, zero external libs!).
  5. **Raw & Telemetry**: Provider breakdown table + copyable raw `members.json`, `board.jsonl`, and `events.jsonl`.
- **New Swarm Modal:** Pick a smart preset (`Focused 1-AI`, `Maker ↔ Breaker`, `Cross-Model Review Panel`, `Full Parallel Swarm`, `Custom`), enter goal + project directory, customize any member's provider/model/effort, and launch directly!
