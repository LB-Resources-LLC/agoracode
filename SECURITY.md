# Security Policy

## Supported Versions

AgoraCode (Cross-Swarm engine) is maintained by **LB Resources** under the Apache 2.0 License. Security fixes are applied to the latest `3.x` release line:

| Version | Supported |
| ------- | --------- |
| 3.x     | Yes       |
| < 3.0   | No        |

## Reporting a Vulnerability

Please **do not** disclose security vulnerabilities in public GitHub issues.

1. Use **GitHub Private Vulnerability Reporting** ("Security" → "Report a vulnerability" on the repository) to share reproduction steps, affected files, and impact assessment.
2. We aim to acknowledge reports within **48 hours** and provide a remediation plan or patch timeline within **7 business days**.
3. Coordinated disclosure credit will be offered upon fix release unless you prefer to remain anonymous.

## Security Architecture

AgoraCode is designed as a **local-first, zero-dependency** Cross-Swarm orchestrator and enforces defense-in-depth boundaries by default:

### 1. Loopback-Only Daemon & Browser Isolation
- The HTTP/SSE server binds strictly to `127.0.0.1` — never `0.0.0.0`.
- **DNS rebinding protection:** Foreign `Host` headers are rejected with `403`.
- **CSRF & cross-port isolation:** Browser `Origin` headers must match the exact loopback scheme and port; `Sec-Fetch-Site: cross-site` requests to `/api/*` are blocked; JSON-body mutating API routes (`POST`, `PATCH`, `PUT`) enforce an exact `Content-Type: application/json` media type, and all mutating routes (`POST`, `PATCH`, `PUT`, `DELETE`) require same-origin browser headers or the daemon token.
- **Content Security Policy:** HTML responses enforce `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- **Daemon identity verification:** MCP/CLI clients verify running daemon ownership using an HMAC nonce challenge tied to the daemon token and `CROSS_SWARM_HOME` fingerprint.

### 2. Credential & Environment Hygiene
- **Env-var-only provider config:** Custom OpenAI-compatible providers stored in `~/.cross-swarm/providers.json` persist only environment variable **names** (`api_key_env`), never literal API keys or bearer tokens. Allowed variable names are deterministically bound to each provider's `id` (`""` for keyless local servers or exact `CROSS_SWARM_PROVIDER_<UPPER_ID_UNDERSCORES>_API_KEY`, e.g., `brutal-kimi` -> `CROSS_SWARM_PROVIDER_BRUTAL_KIMI_API_KEY`) so configured endpoints cannot act as a confused deputy to read another provider's key or unrelated daemon environment variables (such as `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, or general `*_API_KEY` secrets). Restart the daemon after exporting new variables.
- **Subscription CLI & evidence runner isolation:** Built-in subscription CLI child processes strip API key, endpoint-override, and sensitive host credentials (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `*_BASE_URL`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `AWS_*`, `DATABASE_URL`, `SSH_AUTH_SOCK`, etc.). Bake-off evidence checks run under a minimal environment allowlist with `NoDefaultCurrentDirectoryInExePath=1` on Windows and `CROSS_SWARM_DEPTH=1`.

### 3. Custom Provider, CLI & Endpoint Threat Model
- When a daemon token is configured, swarm, bake-off, GC, and provider mutations require the local daemon token (`X-Cross-Swarm-Token`) or both the exact same-origin UI `Origin` and `Sec-Fetch-Site: same-origin`. These checks protect the local browser surface against cross-origin requests. Local programs can supply those headers. The daemon, its data directory, and custom CLI programs share the operator's OS-user trust boundary.
- **Custom CLI `mode: "read"` is a declared-behavior label:** OpenAI-compatible API providers are chat-only (no filesystem/tool access). Custom CLI executables run with the daemon user's permissions without an OS sandbox; `mode: "read"` records the wrapper's declared behavior rather than enforcing filesystem isolation.
- **Platform sandbox limits (Grok on Windows):** On Windows, `grok` CLI builds (`2.0.30`) currently emit a warning that OS-level sandbox enforcement is unavailable on that platform; Grok read mode on Windows therefore relies on CLI tool-denial and permission flags (`--disallowed-tools` / `--deny` / no auto-approval bypass) rather than an OS sandbox.
- **Endpoint transport & SSRF rules:** Custom OpenAI-compatible `base_url` endpoints require HTTPS for remote hosts and allow plain HTTP only for loopback (`127.0.0.1`, `localhost`, `::1`). IPv4/IPv6 link-local literals (`169.254.0.0/16`, `fe80::/10`, IPv4-mapped forms) and known cloud metadata hostnames (`metadata.google.internal`) are rejected. Private-network / LAN HTTPS endpoints (e.g., RFC 1918 `10.x.x.x` / `192.168.x.x` self-hosted vLLM/Ollama servers) are intentionally permitted, so operators should review any custom HTTPS host before running **Test Connection** or sending workspace prompts.

### 4. Filesystem & Process Safety
- **Path traversal prevention:** Swarm IDs, member names, provider IDs, and static asset paths are strictly validated and symlink-checked against `CROSS_SWARM_HOME` and `ui/`.
- **Bounded request bodies:** HTTP payloads are capped at 1 MB with graceful `413` handling.
- **Git & lockfile hardening:** `git` is resolved once to an absolute executable path from absolute `PATH` directories (never the current working directory), invoked with `-c core.fsmonitor= -c core.hooksPath=` inside candidate worktrees after verifying `.git` points to the registered gitdir, and per-swarm on-disk lockfiles serialize concurrent board appends, bake-off evaluations, applies, and GC operations.
- **Cooperative same-OS-user Bake-Off scope:** Worktree Bake-Off is designed for **cooperative same-OS-user automation**, not hostile untrusted-code sandboxing. Clean-room replay (extracting a fresh detached worktree at `base_sha` in a random OS temp directory, applying captured candidate patch bytes, restoring frozen test files and standard test-runner configs from `base_sha`, and re-verifying hashes before `git apply --3way`) protects against manifest forgery, ignored-cache pollution, and check-to-apply TOCTOU races. Defending against hostile in-process unit-test monkey-patching or same-OS-user escape (for example, malicious candidate code inspecting sibling directories, daemon files, or local loopback reads under the operator's own OS account) requires running evaluation inside an external black-box verifier or OS/container sandbox.
- Detached attempts have separate working directories under `<CROSS_SWARM_HOME>/worktrees/<swarmId>/` and share Git metadata. The bake-off tripwire compares the clean starting checkout's HEAD and porcelain status with its observed state during evaluation. It covers tracked changes and ordinary untracked files. Ignored files, Git configuration, and hooks are outside its scope.
- Anonymized bake-off reports issue opaque per-attempt `blind_token` values instead of exposing `attempt_id`, member names, or worktree paths (while still surfacing `mixed_model` warnings when a failover occurred). Patch content itself can still identify a candidate. Forced GC discards repository-ignored files after saving the patch archive.
- CLI providers spawn executables with literal argument arrays. Evidence commands are operator-supplied shell commands and run against candidate files with the daemon user's OS permissions.
- Worker and approved MCP child environments set `CROSS_SWARM_DEPTH=1`. CLI and MCP mutation entry points refuse nested calls when that marker is present. Treat the marker as an orchestration guard within the same OS-user trust boundary.

### 5. Worker MCP Profiles

- Claude and Codex accept only named profiles defined by the operator in `worker-mcp.json`. Claude loads a temporary strict MCP configuration. Codex skips user configuration, disables apps and plugins, and receives the selected MCP settings as CLI arguments. Keep the provider installations and any organization-managed configuration trusted.
- On Windows, Codex workers pass `--ignore-user-config` to prevent inheriting user MCP servers and forward only `[windows].sandbox` (`elevated` or `unelevated`) from the user's Codex config so read-only PowerShell execution succeeds cleanly.
- Declared profile secret values go into the MCP child configuration and are removed from the worker's inherited environment. Codex arguments and Claude's temporary configuration can expose those values to programs running as the same OS user. Grant only credentials suitable for the worker's trust level.
