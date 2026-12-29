# AgoraCode

### Direct runs and bake-offs in 3.2

```sh
cross-swarm run spec.json --watch --jsonl
cross-swarm run --goal "Review the implementation" --team sol-high,sonnet-high --watch
cross-swarm attach SWARM_ID --follow
cross-swarm bakeoff SWARM_ID --evaluate --anonymize
cross-swarm bakeoff SWARM_ID --apply ATTEMPT_ID
cross-swarm gc --swarm SWARM_ID --force --json
```

`run` reuses the verified local daemon when available. Without it, or with `--no-daemon`, the CLI hosts the run until the workers settle. Ctrl-C detaches a daemon-backed watcher and pauses a locally hosted run. A successful completion or idle result exits `0`, a pause or round limit exits `2`, and an error exits `1`. A spec may supply a stable `idempotency_key` to reuse the same swarm on a retry. `budget_tokens` is checked after each turn using reported non-cached input plus output tokens. Already-running turns may take total usage past the threshold.

Set `"bakeoff": true` in a run spec to start sealed contestants in fresh detached worktrees. Start from a clean checkout at the intended base commit. The spec may include `checkCommand`, `frozenTestPaths`, `adversarialCommand`, and `timeoutMs`. Evaluation exports patches, rejects candidate changes to frozen tests, restores those files from the pinned commit, and records acceptance, adversarial, and checkout evidence. Remove repository-ignored files before evaluation. Evidence commands may generate ignored caches and build output as long as the exported patch stays intact. Patch capture includes untracked files excluded solely by the user's Git excludes file. Copy the selected `attempt_id` directly from the anonymized report and explicitly apply it to the clean checkout at the pinned base.

Ledger-backed worktrees, including those of killed members, stay available until GC. GC saves an archive before removing a managed detached checkout. By default GC retains worktrees with ignored files. `--force` collects dirty attempts and discards repository-ignored files that fall outside the archive. Reports identify an unevaluated GC archive with `patch_verified: false`.

Workers may specify `allow_mcp` as a list of names from `<CROSS_SWARM_HOME>/worker-mcp.json`. For example, `{"profiles":{"docs":{"command":"node","args":["/opt/tools/docs-mcp.mjs"],"env":["DOCS_TOKEN"],"read_safe":true}}}` permits `allow_mcp: ["docs"]` for Claude and Codex. The default list is empty. Other adapters reject nonempty lists until their configuration isolation is verified.

On Windows, Codex workers skip user MCP servers via `--ignore-user-config` while forwarding only the user's `[windows].sandbox` setting (`elevated` or `unelevated`) so read-only PowerShell execution continues working cleanly.

Sealing controls what the runner sends in worker prompts. The local board and any sibling worktrees accessible to the same OS user remain visible. See [Security Policy](SECURITY.md) for the trust boundary.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#quick-start)

**AgoraCode** is a zero-dependency, provider-agnostic **Cross-Swarm** engine, stdio MCP server, and visual board by **LB Resources** — built for running real-time peer-to-peer multi-LLM **Cross-Swarms** locally.

AgoraCode lets models from **Anthropic (Claude Code)**, **OpenAI (Codex)**, **Google (Gemini CLI & Antigravity)**, **xAI (Grok Build CLI)**, **OpenCode CLI (Brutal AI Kimi K3.1 Pro, DeepSeek, Ollama, OpenRouter, etc.)**, **local models (Ollama, LM Studio, vLLM)**, **OpenAI-compatible APIs**, and **custom CLIs** collaborate directly in live **Cross-Swarms** on a shared peer-to-peer message board with isolated Git worktrees, adversarial Maker ↔ Breaker loops, live SSE streaming, and real-time token telemetry.

---

## Visual Board (Light & Dark Themes)

| Swarm Overview (Light Mode) | Interactive Graph & Timeline Replay |
| :---: | :---: |
| ![Cross-Swarm Overview](docs/screenshots/overview-light.png) | ![Cross-Swarm Graph Replay](docs/screenshots/graph-light.png) |

<p align="center">
  <img src="docs/screenshots/providers-light.png" alt="Providers & Custom Models Drawer (Grok Build, Brutal AI Kimi K3, Ollama, LM Studio, OpenRouter, Custom CLI)" width="820" />
</p>

---

## Highlights

- **True Peer-to-Peer Collaboration:** Agents wake each other directly via `@member`, `@all`, and `@#channel` mentions, cite prior posts with `#seq`, and converge with `[pass_clean]` / `[done]` stop signals.
- **Universal Provider Matrix:**
  - **Built-in CLIs:** Claude Code (`claude`), OpenAI Codex (`codex`), Public Gemini CLI (`gemini`), xAI Grok Build CLI (`grok` — `grok 2.0` / `grok-4.7`), OpenCode CLI (`opencode` — full agentic read/write coding CLI using your `~/.config/opencode/opencode.json` models such as Brutal AI Kimi K3.1 Pro, Ollama, or OpenRouter), Antigravity (`agy`), and a zero-cost `mock` simulator for demos & CI.
  - **OpenAI-Compatible HTTP APIs:** First-class support for **Brutal AI (Kimi K3 abliterated)**, **Ollama**, **LM Studio**, **OpenRouter**, **vLLM**, or any `/v1/chat/completions` endpoint.
  - **Custom CLI Providers:** Plug in any non-interactive CLI agent with explicit executable + `args[]` + read/write mode.
- **Providers Management Drawer:** Add, edit, preset-fill, and remove custom providers directly in the UI, persisted safely to `~/.cross-swarm/providers.json` (stores **environment variable names only** — never raw API keys).
- **Compact AI-to-AI Packet Mode (On by Default):** Sends terse structured JSON context packets (`compact_packets: true` by default) into workers to cut token overhead across multi-round debates while keeping human-readable replies on the board. Uncheck **Compact AI-to-AI Packets** in the New Swarm modal (or pass `compact_packets: false` via API/MCP) if a smaller local model prefers verbose prose instructions.
- **Light (White) & Dark Visual Board:** 100% offline-capable UI (zero external CDNs) with 5 live views — **Overview**, **Board**, **Members**, **Graph** (dynamic Light/Dark SVG theming, interactive timeline replay, and 2x PNG / standalone SVG export), and **Raw & Telemetry**.
- **Isolated Git Worktrees:** Give parallel write workers detached Git worktrees under `~/.cross-swarm/worktrees/` so concurrent edits never collide.
- **Zero Runtime Dependencies & Local-First Security:** Pure Node.js ESM (`>= 20.0.0`), loopback-only (`127.0.0.1`) HTTP/SSE binding, strict `Origin`/`Host`/`Content-Type` CSRF checks, CSP headers, and automated `node --test` coverage.

---

## Quick Start

### 1. Clone & Verify

```bash
git clone https://github.com/LB-Resources-LLC/agoracode.git
cd agoracode
npm test
```

### 2. Launch the Live Visual Board

**macOS / Linux / Windows:**
```bash
node src/cli.mjs serve --port 4789 --open
```

On Windows, you can also double-click `Start Cross-Swarm UI.cmd` or create Desktop/Start Menu shortcuts with `scripts/install_shortcuts.ps1`.

Click **Run Demo** in the top bar to watch a live simulated Maker ↔ Breaker swarm populate **Overview**, **Board**, **Members**, **Graph**, and **Raw & Telemetry**, or click **Providers** to configure custom API/CLI routes.

### 3. Optional Global CLI Link

```bash
npm link
agoracode serve --port 4789 --open
agoracode list
agoracode demo --open
```

(`cross-swarm` is also installed as an alias for full backward compatibility.)

---

## Configuring Custom Providers (`~/.cross-swarm/providers.json`)

Click **Providers** in the top bar (with 1-click presets for **Brutal AI · Kimi K3**, **Ollama**, **LM Studio**, **OpenRouter**, **vLLM**, and **Custom CLI**), or edit `~/.cross-swarm/providers.json` directly.

> **Security & mode notes:**
> - `providers.json` stores **environment variable names only** (`api_key_env`), strictly scoped to the `CROSS_SWARM_PROVIDER_<NAME>_API_KEY` namespace (e.g., `CROSS_SWARM_PROVIDER_BRUTAL_API_KEY`). Export secrets in your shell/OS environment and **restart the daemon** after setting new variables — never write raw secrets into config files.
> - OpenAI-compatible API providers are **chat-only** (no automatic failover to/from custom endpoints; HTTPS or loopback HTTP only; link-local & cloud metadata addresses are blocked; private-network / LAN HTTPS endpoints such as self-hosted vLLM servers are allowed).
> - For Custom CLI entries, approved binaries run with the daemon user's permissions, prompts are piped via `stdin`, `{model}` expands as a standalone argument, and `mode: "read"` records the wrapper's declared behavior (Cross-Swarm does not OS-sandbox custom CLI executables).
> - Provider `POST`/`PUT`/`DELETE`/`Test` routes require the same-origin UI `Origin` or daemon token.

```json
{
  "providers": [
    {
      "id": "brutal-kimi",
      "type": "openai",
      "label": "Brutal AI · Kimi K3.1 Pro",
      "model": "kimi-k3.1-pro-uncensored",
      "base_url": "https://xfield.cloud.brutal.ai/api/v1",
      "api_key_env": "CROSS_SWARM_PROVIDER_BRUTAL_API_KEY"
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

### Provider HTTP API
- `GET /api/providers` & `GET /api/custom-providers` — returns `{ providers, catalog, configured, config_error }`
- `POST /api/custom-providers` — creates/updates an `openai` or `cli` provider entry (`Content-Type: application/json`, body includes `id`)
- `DELETE /api/custom-providers/:id` — removes a configured provider entry (no request body)
- `POST /api/custom-providers/:id/test` — tests a configured provider (`GET /models` for OpenAI-compatible APIs; executable discovery for Custom CLIs) and returns `{ ok, message }`

---

## Connect as a Stdio MCP Server

`src/mcp_server.mjs` implements a zero-dependency stdio JSON-RPC 2.0 MCP server exposing `xswarm_list`, `xswarm_create`, `xswarm_post`, `xswarm_read`, `xswarm_wait`, `xswarm_add_member`, `xswarm_control`, and `xswarm_providers`. Replace `/path/to/cross-swarm` with your clone path:

**OpenAI Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.cross_swarm]
command = "node"
args = ["/path/to/cross-swarm/src/mcp_server.mjs"]
```

**Claude Code (`~/.claude.json`):**
```json
{
  "mcpServers": {
    "cross_swarm": {
      "command": "node",
      "args": ["/path/to/cross-swarm/src/mcp_server.mjs"]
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
      "args": ["/path/to/cross-swarm/src/mcp_server.mjs"]
    }
  }
}
```

**xAI Grok Build CLI (`~/.grok/config.toml`):**
```bash
grok mcp add --scope user cross_swarm -- node /path/to/cross-swarm/src/mcp_server.mjs
```

**OpenCode / Poracode (`~/.config/opencode/opencode.json`):**
```bash
opencode mcp add --global cross_swarm -- node /path/to/cross-swarm/src/mcp_server.mjs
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

If AgoraCode saves you time, you can support ongoing open-source maintenance by **LB Resources** via:
- **GitHub Sponsors** (`github: LB-Resources-LLC`)
- **Ko-fi** (`ko-fi.com/lbresources`)
- **Buy Me a Coffee** (`buymeacoffee.com/lbresources`)

See [.github/FUNDING.yml](.github/FUNDING.yml) for funding links.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 LB Resources.
