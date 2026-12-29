import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SwarmEngine } from "../src/swarm_engine.mjs";
import {
  buildDiagnostics,
  buildGitHubIssueUrl,
  formatDiagnosticMarkdown,
  sanitizeDiagnosticText,
} from "../src/doctor.mjs";
import { parseArgs } from "../src/cli.mjs";

test("sanitizeDiagnosticText strips OS home directories and secret tokens", () => {
  const raw = [
    "Error at C:\\Users\\alice\\secret-repo\\app.mjs",
    "macOS path /Users/bob/.config/foo and Linux /home/carol/work",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig",
    "OPENAI_API_KEY=sk-1234567890abcdef1234567890 ghp_abcdef1234567890abcd",
    "npm_1234567890abcdef123456",
  ].join("\n");
  const clean = sanitizeDiagnosticText(raw, "C:\\Users\\alice");
  assert.doesNotMatch(clean, /alice|bob|carol/i);
  assert.doesNotMatch(clean, /sk-123456|ghp_abcdef|npm_123456|eyJhbGci/i);
  assert.match(clean, /<REDACTED>/);
});

test("buildDiagnostics omits daemon tokens, binary paths, and custom provider URLs", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agora-doctor-test-"));
  try {
    const engine = new SwarmEngine({ homeDir: tmpHome, reconcileOrphans: false });
    const report = buildDiagnostics(engine, {
      daemon: { pid: 1234, url: "http://127.0.0.1:4789", token: "SUPER_SECRET_DAEMON_TOKEN_123" },
      gitVersion: "git version 2.47.0",
      version: "3.2.1",
      homeDir: tmpHome,
    });
    const serialized = JSON.stringify(report);
    assert.doesNotMatch(serialized, /SUPER_SECRET_DAEMON_TOKEN_123/);
    assert.doesNotMatch(serialized, /bin/);
    assert.equal(report.agoracode_version, "3.2.1");
    assert.equal(report.daemon.status, "running");
    assert.equal(report.daemon.port, 4789);
    assert.equal(report.telemetry, "none (offline local diagnostic only)");

    const md = formatDiagnosticMarkdown(report);
    assert.match(md, /AgoraCode Diagnostic Summary/);
    assert.match(md, /v3\.2\.1/);

    const issueUrl = buildGitHubIssueUrl(report);
    assert.ok(issueUrl.startsWith("https://github.com/LB-Resources-LLC/agoracode/issues/new?"));
    assert.match(issueUrl, /template=bug_report\.md/);
    engine.shutdown();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("CLI parses doctor and bug-report commands with --json and --open", () => {
  const d = parseArgs(["doctor", "--json"]);
  assert.equal(d.command, "doctor");
  assert.equal(d.flags.json, true);

  const b = parseArgs(["bug-report", "--open"]);
  assert.equal(b.command, "bug-report");
  assert.equal(b.flags.open, true);
});
