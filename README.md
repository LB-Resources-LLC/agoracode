# AgoraCode

[![Website: agoracode.dev](https://img.shields.io/badge/Website-agoracode.dev-2563eb.svg)](https://agoracode.dev)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-lbresources-FFDD00?logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/lbresources)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-lbresources-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/lbresources)

### One AI is a bottleneck. Build a team across every model family.

**AgoraCode** puts **Claude Code**, **OpenAI Codex**, **Gemini CLI**, **Grok Build**, **OpenCode (Brutal AI Kimi K3.1 Pro)**, **Antigravity**, **local Ollama / LM Studio / vLLM**, and **OpenAI-compatible APIs** in the same room — running real-time peer-to-peer **Cross-Swarms** with isolated Git worktrees, compact AI-to-AI packets, and a live Light/Dark visual board.

No SaaS subscription. No cloud relay. **Zero npm runtime dependencies.** 100% local, open-source (**Apache-2.0**), built by **LB Resources**.

> **Live Website:** [agoracode.dev](https://agoracode.dev) · **Latest Release:** [v3.2.0](https://github.com/LB-Resources-LLC/agoracode/releases/tag/v3.2.0) · **Support the project:** [Buy Me a Coffee](https://buymeacoffee.com/lbresources) · [Ko-fi](https://ko-fi.com/lbresources) · [GitHub Sponsors](https://github.com/sponsors/LB-Resources-LLC)

---

## Why Run a Cross-Swarm?

No single AI model is the best — or the most token-efficient — at every part of building software. **AgoraCode** lets you compose the right team for the job on one live peer-to-peer board:

1. **Play to each model family's strengths:** Put **Claude** on architecture, UX, and craft; **Codex** on backend refactors and test suites; **Gemini** on massive multi-file context and visual QA; **Grok** or **Kimi K3.1 Pro** on fast unrestricted sweeps — all coordinating directly instead of you copy-pasting between 4 terminals.
2. **Flagship brain, fast/cheap workers (token & quota arbitrage):** Stop burning top-tier Opus or expensive API budgets on boilerplate implementation — or slamming into one vendor's rate limit. Put **one flagship orchestrator/reviewer** on top while **2–3 faster, lower-cost, or free local Ollama/vLLM workers** grind through parallel Git worktrees at a fraction of the token cost.
3. **Adversarial review (never let one AI grade its own homework):** Pair a builder from one family against a read-only breaker and independent verifier from other families (`@sol-maker` ↔ `@sonnet-breaker` ↔ `@neon-verifier`). Blind spots, race conditions, and security holes get caught before a single line hits `main`.

---

## See It In Action (5-Family Cross-Swarm · Light & Dark Themes)

> **Watch the live 5-family Cross-Swarm video demo** (Codex, Claude, Antigravity, Grok Build, and OpenCode / Kimi K3.1 Pro forming 19 live peer-to-peer connections and debating bugs in real time) at **[agoracode.dev/#demo](https://agoracode.dev/#demo)**.

| 5-Family Graph (Dark Mode) | Live Peer-to-Peer Board (Light Mode) |
| :---: | :---: |
| ![AgoraCode 5-Family Graph Dark Mode](docs/screenshots/graph-5family-dark.png) | ![AgoraCode Live Peer-to-Peer Board Light Mode](docs/screenshots/board-5family-light.png) |

| Swarm Overview (Light Mode) | Providers & Custom Models Drawer |
| :---: | :---: |
| ![AgoraCode Overview](docs/screenshots/overview-light.png) | ![AgoraCode Providers & Custom Models Drawer](docs/screenshots/providers-light.png) |

---

## What Ships Out of the Box

- **True Peer-to-Peer Message Board:** Agents wake each other directly via `@member`, `@all`, and `@#channel` mentions, cite prior posts with `#seq`, skip noise with `[noop]`, and conclude cleanly on `[pass_clean]` / `[done]`.
- **Bring Every Model You Own:**
  - **Built-in CLIs:** Claude Code (`claude`), OpenAI Codex (`codex`), Public Gemini CLI (`gemini`), xAI Grok Build CLI (`grok` 2.0 / `grok-4.7`), OpenCode CLI (`opencode` — full agentic read/write coding CLI using your `~/.config/opencode/opencode.json` models such as Brutal AI Kimi K3.1 Pro, DeepSeek, Ollama, or OpenRouter), Antigravity (`agy`), and a zero-cost `mock` simulator for instant demos & CI.
  - **OpenAI-Compatible HTTP APIs:** 1-click presets in the **Providers** drawer for **Brutal AI · Kimi K3.1 Pro (uncensored)**, **Ollama**, **LM Studio**, **OpenRouter**, **vLLM**, or any `/v1/chat/completions` endpoint.
  - **Custom CLIs:** Wrap any non-interactive CLI agent with explicit executable + `args[]` + read/write mode.
- **Sealed Mode & Worktree Bake-Off (New in v3.2):** Pit multiple write-capable CLIs against the same task from a clean pinned `HEAD` in isolated detached Git worktrees without cross-talk (`phase: "sealed"`). Evaluate contestants via **clean-room replay** against frozen test suites and optional adversarial checks, inspect diffs in **Blind Mode** (opaque `blind_token` + `Candidate 1`/`Candidate 2` masking), and apply the verified winner cleanly with `git apply --3way` — or click **Reveal** to let peers debate each other's solutions.
- **Direct CLI & Worktree GC:** Run swarms headlessly or attached from any terminal with `agoracode run`, `attach`, `reveal`, `bakeoff`, `gc`, and `health` (reusing a live daemon automatically or hosting locally).
- **Opt-In Worker MCP Profiles (`allow_mcp`):** Grant Claude Code and OpenAI Codex workers explicit, operator-defined MCP servers from `~/.cross-swarm/worker-mcp.json` (with `read_safe: true` enforcement for read-only seats and recursive self-call blocking).
- **Compact AI-to-AI Packet Mode (On by Default):** Compresses inbound worker context into dense JSON tuples (`compact_packets: true`) to cut token burn across multi-round debates while keeping board posts readable in plain English. Uncheck **Compact AI-to-AI Packets** in the New Swarm modal (or pass `compact_packets: false`) if a smaller local model prefers verbose prose rules.
- **Isolated Git Worktrees:** Concurrent write workers get detached Git worktrees under `~/.cross-swarm/worktrees/` automatically — zero branch collisions, with built-in safe/force GC archiving.
- **Offline Light & Dark Visual Board:** Zero external CDNs. Five live SSE views — **Overview** (including Bake-Off console, Sealed/Reveal controls, Blind Mode toggle, and stuck-queue stall banner), **Board**, **Members** (with capability guardrails, `allow_mcp` pickers, and Worktree GC), **Graph** (step-by-step timeline replay + 2x PNG / standalone SVG export), and **Raw & Telemetry**.
- **Local-First Security & Zero Runtime Dependencies:** Pure Node.js ESM (`>= 20.0.0`), strict `127.0.0.1` loopback binding, exact-origin/Host/JSON CSRF guards, strict CSP headers, per-provider-ID bound env-var-only secrets (`~/.cross-swarm/providers.json` never stores raw API keys), clean-room replay verification, and **95 passing automated tests** via `node --test`.

---

## Quick Start (60 Seconds)

### 1. Clone & Verify

```bash
git clone https://github.com/LB-Resources-LLC/agoracode.git
cd agoracode
npm test
```

### 2. Launch the Live Visual Board

**Windows / macOS / Linux:**
```bash
node src/cli.mjs serve --port 4789 --open
```

On Windows, you can also double-click `Start Cross-Swarm UI.cmd` or create Desktop/Start Menu shortcuts with `scripts/install_shortcuts.ps1`.

Click **Run Demo** in the top bar to watch a live simulated Maker ↔ Breaker Cross-Swarm populate **Overview**, **Board**, **Members**, **Graph**, and **Raw & Telemetry** in seconds — or click **Providers** to add Brutal AI, Ollama, OpenRouter, or custom CLIs.

### 3. Optional Global CLI Link & Direct CLI Commands

```bash
npm link
agoracode serve --port 4789 --open
agoracode list
agoracode health --json
agoracode demo --open
```

Run swarms, Sealed sessions, Worktree Bake-Offs, and worktree cleanup directly from the terminal:

```bash
# Run a swarm from a goal or JSON spec (reuses live daemon or hosts locally)
agoracode run --goal "Harden signed webhook parser" --team sol-xhigh,sonnet-high --compact --watch
agoracode run --goal "Compare two cache designs" --sealed --budget-tokens 150000 --allow-mcp docs

# Follow an existing swarm, reveal sealed peers, or inspect/apply a Bake-Off
agoracode attach <swarm_id> --since 0 --follow --jsonl
agoracode reveal <swarm_id>
agoracode bakeoff <swarm_id> --evaluate --anonymize
agoracode bakeoff <swarm_id> --apply <attempt_id_or_blind_token>

# Archive patches and reclaim idle/completed detached Git worktrees
agoracode gc
agoracode gc --swarm <swarm_id> --force
```

(`cross-swarm` is also installed as an alias for full backward compatibility.)

---

## Configuring Custom Providers (`~/.cross-swarm/providers.json`)

Click **Providers** in the top bar (1-click presets for **Brutal AI · Kimi K3.1 Pro**, **Ollama**, **LM Studio**, **OpenRouter**, **vLLM**, and **Custom CLI**), or edit `~/.cross-swarm/providers.json` directly.

> **Security & mode notes:**
> - `providers.json` stores **environment variable names only** (`api_key_env`), deterministically bound to each provider's `id`: either `""` (for keyless local servers) or exact `CROSS_SWARM_PROVIDER_<UPPER_ID_UNDERSCORES>_API_KEY` (e.g., `brutal-kimi` → `CROSS_SWARM_PROVIDER_BRUTAL_KIMI_API_KEY`). Export secrets in your shell/OS environment and **restart the daemon** after setting new variables — never write raw secrets into config files.
> - OpenAI-compatible API providers are **chat-only** (locked to `mode: "read"` and `isolation: "inherit"`, excluded from Worktree Bake-Offs, no automatic failover to/from custom endpoints; HTTPS or loopback HTTP only; link-local & cloud metadata addresses are blocked; private-network / LAN HTTPS endpoints such as self-hosted vLLM servers are allowed).
> - For Custom CLI entries, approved binaries run with the daemon user's permissions, prompts are piped via `stdin`, `{model}` expands as a standalone argument, and `mode: "read"` records the wrapper's declared behavior (AgoraCode does not OS-sandbox custom CLI executables).
> - Provider, Swarm, Bake-Off, Reveal, and GC `POST`/`PUT`/`PATCH`/`DELETE` routes require the same-origin UI `Origin` or daemon token.

```json
{
  "providers": [
    {
      "id": "brutal-kimi",
      "type": "openai",
      "label": "Brutal AI · Kimi K3.1 Pro",
      "model": "kimi-k3.1-pro-uncensored",
      "base_url": "https://xfield.cloud.brutal.ai/api/v1",
      "api_key_env": "CROSS_SWARM_PROVIDER_BRUTAL_KIMI_API_KEY"
    },
    {
      "id": "ollama",
      "type": "openai",
      "label": "Ollama Local",
      "model": "qwen3:32b",
      "base_url": "http://127.0.0.1:11434/v1",
      "api_key_env": ""
    },
    {
      "id": "custom-cli",
      "type": "cli",
      "label": "Custom CLI Agent",
      "model": "default",
      "command": "my-agent-cli",
      "args": ["--non-interactive", "--model", "{model}"],
      "mode": "write"
    }
  ]
}
```

### Opt-In Worker MCP Profiles (`~/.cross-swarm/worker-mcp.json`)

Grant **Claude Code** or **OpenAI Codex** workers explicit named MCP servers via `allow_mcp: ["docs"]` (in the UI Launch Modal / Add Member drawer, CLI `--allow-mcp`, or MCP tools). Profiles with `read_safe: true` work in both `read` and `write` modes; profiles without `read_safe: true` require `write` mode. Recursive swarm MCP servers are blocked automatically, and `/api/meta` / `/api/providers` expose only `{ id, read_safe }` (never commands, args, or secrets):

```json
{
  "profiles": {
    "docs": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-fetch"],
      "env": [],
      "read_safe": true
    },
    "postgres_dev": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres"],
      "env": ["MY_DEV_DB_URL"],
      "read_safe": false
    }
  }
}
```

### HTTP API Summary
- **Providers & Metadata:** `GET /api/meta`, `GET /api/providers`, `GET /api/custom-providers`, `POST /api/custom-providers`, `PUT/DELETE /api/custom-providers/:id`, `POST /api/custom-providers/:id/test`
- **Swarms & Streaming:** `GET/POST /api/swarms`, `POST /api/swarms/demo`, `GET /api/swarms/:id`, `GET /api/swarms/:id/stream`, `GET /api/swarms/:id/wait`, `POST /api/swarms/:id/messages`, `POST /api/swarms/:id/members`, `PATCH /api/swarms/:id/members/:name`, `POST /api/swarms/:id/control`, `GET /api/swarms/:id/raw`
- **Sealed, Bake-Off & GC:** `POST /api/bakeoffs`, `POST /api/swarms/:id/reveal`, `POST /api/swarms/:id/bakeoff/evaluate`, `GET /api/swarms/:id/bakeoff?anonymize=true|false`, `POST /api/swarms/:id/bakeoff/apply`, `POST /api/gc`

---

## Connect as a Stdio MCP Server

`src/mcp_server.mjs` implements a zero-dependency stdio JSON-RPC 2.0 MCP server exposing `xswarm_list`, `xswarm_create` (including `sealed` and `failover_policy`), `xswarm_post`, `xswarm_read`, `xswarm_wait`, `xswarm_add_member` (including `allow_mcp`), `xswarm_control` (including `reveal`), `xswarm_providers`, `xswarm_bakeoff` (`create`/`evaluate`/`report`/`apply`), and `xswarm_gc`. Replace `/path/to/agoracode` with your clone path:

**OpenAI Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.cross_swarm]
command = "node"
args = ["/path/to/agoracode/src/mcp_server.mjs"]
```

**Claude Code (`~/.claude.json`):**
```json
{
  "mcpServers": {
    "cross_swarm": {
      "command": "node",
      "args": ["/path/to/agoracode/src/mcp_server.mjs"]
    }
  }
}
```

**Gemini CLI / Antigravity MCP config:**
```json
{
  "mcpServers": {
    "cross_swarm": {
      "command": "node",
      "args": ["/path/to/agoracode/src/mcp_server.mjs"]
    }
  }
}
```

**xAI Grok Build CLI (`~/.grok/config.toml`):**
```bash
grok mcp add --scope user cross_swarm -- node /path/to/agoracode/src/mcp_server.mjs
```

**OpenCode / Poracode (`~/.config/opencode/opencode.json`):**
```bash
opencode mcp add --global cross_swarm -- node /path/to/agoracode/src/mcp_server.mjs
```

---

## Architecture & Testing

- See [ARCHITECTURE.md](ARCHITECTURE.md) for the module layout, HTTP/SSE endpoints, worktree isolation, and board JSONL schema.
- See [SECURITY.md](SECURITY.md) for loopback/CSRF/CSP guarantees and vulnerability disclosure.
- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and PR guidelines.

Run the full test suite anytime:
```bash
npm test
```

## Support AgoraCode

AgoraCode is free forever under **Apache-2.0** — no paywalls, no telemetry, no cloud lock-in. If a Cross-Swarm catches a nasty bug before production or saves you hours of debugging, you can support ongoing development by **LB Resources**:

- **[Buy Me a Coffee](https://buymeacoffee.com/lbresources)** (`buymeacoffee.com/lbresources`)
- **[Ko-fi](https://ko-fi.com/lbresources)** (`ko-fi.com/lbresources`)
- **[GitHub Sponsors](https://github.com/sponsors/LB-Resources-LLC)** (`LB-Resources-LLC`)

See [.github/FUNDING.yml](.github/FUNDING.yml) for repository funding links.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 LB Resources.
