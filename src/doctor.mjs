import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const ISSUE_BASE_URL = "https://github.com/LB-Resources-LLC/agoracode/issues/new";
const BUILTIN_PROVIDERS = new Set(["codex", "claude", "agy", "gemini", "grok", "opencode", "mock"]);

export function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
    return String(pkg.version || "unknown");
  } catch {
    return "unknown";
  }
}

export function detectGitVersion() {
  try {
    return execFileSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "not detected";
  }
}

export function sanitizeDiagnosticText(input, homeDir = os.homedir()) {
  let text = String(input ?? "");
  if (homeDir) {
    const escapedNative = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const posixHome = homeDir.replace(/\\/g, "/");
    const escapedPosix = posixHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(escapedNative, "gi"), "~");
    text = text.replace(new RegExp(escapedPosix, "gi"), "~");
  }
  text = text
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>]+/gi, "~")
    .replace(/[A-Za-z]:\/Users\/[^\/\s"'`<>]+/gi, "~")
    .replace(/\/Users\/[^\/\s"'`<>]+/g, "~")
    .replace(/\/home\/[^\/\s"'`<>]+/g, "~")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, "$1<REDACTED>")
    .replace(/\b(sk-[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|npm_[A-Za-z0-9_]{12,}|xai-[A-Za-z0-9_\-]{12,}|AIza[A-Za-z0-9_\-]{16,})\b/g, "<REDACTED>")
    .replace(/([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*[=:]\s*)([^\s"',;]+)/gi, "$1<REDACTED>");
  return text;
}

export function buildDiagnostics(engine, { daemon = null, gitVersion = detectGitVersion(), version = readPackageVersion(), homeDir = os.homedir() } = {}) {
  const meta = engine.getMeta();
  const providers = {};
  let customCount = 0;
  for (const [id, info] of Object.entries(meta.providers || {})) {
    if (info?.custom || !BUILTIN_PROVIDERS.has(id)) {
      customCount += 1;
      continue;
    }
    providers[id] = {
      available: Boolean(info?.available),
      health: String(info?.health || (info?.available ? "ok" : "offline")),
    };
  }
  const alerts = (meta.active_alerts || []).slice(0, 10).map((alert) => ({
    provider: String(alert.provider || "unknown"),
    severity: String(alert.severity || "warning"),
    code: String(alert.error_code || alert.code || "unknown"),
    message: sanitizeDiagnosticText(String(alert.message || "").slice(0, 200), homeDir),
  }));

  let port = null;
  if (daemon?.url) {
    try {
      port = Number(new URL(daemon.url).port) || null;
    } catch {
      port = null;
    }
  }

  return {
    agoracode_version: version,
    node_version: process.version,
    os: `${os.platform()} ${os.release()} (${os.arch()})`,
    git: gitVersion,
    daemon: daemon ? { status: "running", port } : { status: "not registered", port: null },
    providers,
    custom_providers_configured: customCount,
    active_alerts: alerts,
    telemetry: "none (offline local diagnostic only)",
  };
}

export function formatDiagnosticMarkdown(report) {
  const providerLines = Object.entries(report.providers || {})
    .map(([id, info]) => `- \`${id}\`: ${info.available ? "ready" : "not detected"} (${info.health})`)
    .join("\n");
  const alertSection = report.active_alerts?.length
    ? report.active_alerts.map((a) => `- [${a.severity}] \`${a.provider}\` (${a.code}): ${a.message}`).join("\n")
    : "- none";
  return [
    "### AgoraCode Diagnostic Summary (Offline · Sanitized)",
    "",
    `- **AgoraCode:** \`v${report.agoracode_version}\``,
    `- **Node.js:** \`${report.node_version}\``,
    `- **OS:** \`${report.os}\``,
    `- **Git:** \`${report.git}\``,
    `- **Daemon:** \`${report.daemon.status}\`${report.daemon.port ? ` (port ${report.daemon.port})` : ""}`,
    `- **Custom providers configured:** ${report.custom_providers_configured}`,
    "",
    "**Built-in providers:**",
    providerLines || "- none",
    "",
    "**Active alerts (redacted):**",
    alertSection,
  ].join("\n");
}

export function buildGitHubIssueUrl(report) {
  const markdown = formatDiagnosticMarkdown(report);
  const body = [
    "## What happened?",
    "<!-- Describe the crash or bug here -->",
    "",
    "## Steps to reproduce",
    "1. ",
    "",
    markdown,
  ].join("\n");
  const params = new URLSearchParams({
    template: "bug_report.md",
    title: `[Bug] `,
    body,
  });
  return `${ISSUE_BASE_URL}?${params.toString()}`;
}
