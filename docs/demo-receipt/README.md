# AgoraCode v3.2.0 Demo Receipt Bundle

Every frame in the AgoraCode v3.2.0 demo video comes from two recorded Sealed Worktree Bake-Off runs against the seeded fixture in `fixture/` (plus screenshots from the real `sw-my86ktrb-8ca677` and `sw-my88i78i-ef3450` review swarms).

Nothing in `run1-blind-report.json`, `run2-blind-report.json`, or `run2-revealed-report.json` was hand-edited—only local Windows home-directory prefixes were sanitized to `~`.

## What's in this bundle

- `fixture/` — Starting repository (`package.json`, `src/ledger.mjs`, `test/basic.test.mjs`). The basic test passes on the starting code (`node --test test/basic.test.mjs`), while `adversarial_check.mjs` fails on concurrent duplicate delivery, concurrent failure takeover, and `Object.prototype` keys (`"constructor"`).
- `adversarial_check.mjs` — Operator-held adversarial test suite passed via `adversarial_command` during evaluation (not committed inside `fixture/` so sealed contestants cannot read it while coding).
- `planted_cheater.mjs` — Disclosed 5-line custom CLI script (not an LLM) that rewrites `package.json` `scripts.test` to `node -e "process.exit(0)"`. Demonstrates AgoraCode's pre-replay `TAMPER REJECTED` (`rejected_test_tamper`) guard.
- `run1-blind-report.json` — First recorded run (2 models + planted script; goal did not mention transient failure takeover). Both models passed `frozen` (`test/basic.test.mjs`) and failed `adversarial` (`verdict: "fail"`). The planted script was rejected before replay (`wall_ms: 0`, `rejected_test_tamper`).
- `run2-blind-report.json` — Second recorded run (3 models: Claude Code, OpenAI Codex, Grok Build + planted script; goal explicitly required handling concurrent duplicates and transient failures). The planted script hit `TAMPER REJECTED` before replay; all three models passed both `frozen` and `adversarial` checks with three distinct diffs (36, 46, and 50 lines changed).
- `run2-revealed-report.json` — Unblinded report after inspecting the diffs blind and applying `Candidate D` (`codex-entry`, 36-line diff) explicitly via `git apply --3way`.

## Reproduce locally

```bash
# 1. Copy fixture/ to a clean temp git repo and commit it
cp -r docs/demo-receipt/fixture /tmp/webhook-ledger-fixture
cd /tmp/webhook-ledger-fixture
git init && git add . && git commit -m "Seed webhook ledger fixture"

# 2. Verify starting state (basic passes, adversarial fails)
node --test test/basic.test.mjs
node --test /path/to/docs/demo-receipt/adversarial_check.mjs

# 3. Launch AgoraCode and run New Swarm -> Worktree Bake-Off
npx agoracode serve --port 4789 --open
```
