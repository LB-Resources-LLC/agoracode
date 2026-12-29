# Contributing to AgoraCode

Thank you for contributing to **AgoraCode** (the Cross-Swarm engine by **LB Resources**)! We welcome bug reports, provider adapters, UI/UX refinements, cross-platform fixes, and documentation improvements.

## Core Design Principles

1. **Zero runtime dependencies:** The daemon, CLI, MCP server, and web UI run purely on Node.js built-in modules (`node:http`, `node:child_process`, `node:fs`, `node:crypto`, `node:test`) and vanilla ES2022/HTML/CSS/SVG — no external npm packages or third-party CDNs.
2. **Cross-platform parity:** Everything must work cleanly across **Windows**, **macOS**, and **Linux** (`path.join`, cross-platform process termination, no bash-only or PowerShell-only assumptions in `src/`).
3. **Local-first security:** Preserve loopback-only binding, exact-origin/CSRF checks, CSP headers, path traversal guards, and env-var-only secret handling in `~/.cross-swarm/providers.json`.
4. **Offline-capable UI:** Both Light and Dark themes, including the interactive Graph SVG and SVG/PNG exports, must render cleanly offline from `360px` sidecar panes to wide desktop displays.

## Local Development Setup

**Prerequisites:** Node.js `>= 20.0.0` (Node 24+ recommended) and Git.

```bash
git clone https://github.com/LB-Resources-LLC/agoracode.git
cd agoracode
npm test
npm start
```

- Start the visual board with auto-open:
  ```bash
  node src/cli.mjs serve --port 4789 --open
  ```
- Run the stdio MCP server directly:
  ```bash
  node src/mcp_server.mjs
  ```

## Adding a New Provider

- **For personal/team endpoints (no code changes required):** Use the **Providers** drawer in the UI or edit `~/.cross-swarm/providers.json` to add any OpenAI-compatible API (Ollama, LM Studio, OpenRouter, vLLM, Brutal AI, etc.) or custom CLI agent.
- **For built-in upstream providers:** Register an adapter in `src/runners.mjs` via `registerProvider(name, adapter)` with:
  - Cross-platform binary discovery and non-interactive streaming flags
  - `AbortSignal` cancellation support
  - Token/activity parser coverage in `tests/`
  - Light & Dark palette entries in `ui/styles.css`, `ui/graph.js`, and `ui/app.js`

## Pull Request Checklist

- [ ] `npm test` passes cleanly with new or updated regression tests covering your change.
- [ ] Zero runtime dependencies added (`package.json` has no `dependencies` block).
- [ ] No hardcoded personal paths, usernames, or API keys anywhere in code, tests, or docs.
- [ ] UI changes verified in **both Light and Dark themes** (including the Graph tab and narrow sidecar viewport).
- [ ] Security invariants in [SECURITY.md](SECURITY.md) remain intact.

## License

By contributing to AgoraCode, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
