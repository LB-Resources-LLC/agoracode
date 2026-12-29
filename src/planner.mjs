import { PROVIDER_CATALOG } from "./runners.mjs";

const TIER_FALLBACKS = {
  "neon-high": {
    provider: "agy",
    tier: "neon-high",
    label: "Neon High",
    model: "gemini-4-neon-high",
    effort: "high",
    badgeColor: "#32cbbc",
    costTier: "high",
    costRank: 3,
  },
  "neon-xhigh": {
    provider: "agy",
    tier: "neon-xhigh",
    label: "Neon XHigh",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    badgeColor: "#32cbbc",
    costTier: "high",
    costRank: 3,
  },
  "neon-medium": {
    provider: "agy",
    tier: "neon-medium",
    label: "Neon Medium",
    model: "gemini-4-neon-medium",
    effort: "medium",
    badgeColor: "#32cbbc",
    costTier: "low",
    costRank: 1,
  },
  hydrogen: {
    provider: "agy",
    tier: "hydrogen",
    label: "Hydrogen",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    badgeColor: "#32cbbc",
    costTier: "low",
    costRank: 1,
  },
  "opus-overflow": {
    provider: "agy",
    tier: "opus-overflow",
    label: "Opus Overflow",
    model: "claude-opus-5-5-high",
    effort: "high",
    badgeColor: "#b498fa",
    costTier: "premium",
    costRank: 4,
  },
  "sol-high": {
    provider: "codex",
    tier: "sol-high",
    label: "Sol High",
    model: "gpt-6.2-sol",
    effort: "high",
    badgeColor: "#eab85f",
    costTier: "low",
    costRank: 1,
  },
  "sol-xhigh": {
    provider: "codex",
    tier: "sol-xhigh",
    label: "Sol XHigh",
    model: "gpt-6.2-sol",
    effort: "xhigh",
    badgeColor: "#eab85f",
    costTier: "standard",
    costRank: 2,
  },
  "sol-max": {
    provider: "codex",
    tier: "sol-max",
    label: "Sol Max",
    model: "gpt-6.2-sol",
    effort: "max",
    badgeColor: "#eab85f",
    costTier: "standard",
    costRank: 2,
  },
  "sol-medium": {
    provider: "codex",
    tier: "sol-medium",
    label: "Sol Medium",
    model: "gpt-6.2-sol",
    effort: "medium",
    badgeColor: "#eab85f",
    costTier: "low",
    costRank: 1,
  },
  "astra-high": {
    provider: "codex",
    tier: "astra-high",
    label: "Astra High",
    model: "gpt-6.3-astra",
    effort: "high",
    badgeColor: "#6fa9fe",
    costTier: "standard",
    costRank: 2,
  },
  "astra-xhigh": {
    provider: "codex",
    tier: "astra-xhigh",
    label: "Astra XHigh",
    model: "gpt-6.3-astra",
    effort: "xhigh",
    badgeColor: "#6fa9fe",
    costTier: "standard",
    costRank: 2,
  },
  "sonnet-high": {
    provider: "claude",
    tier: "sonnet-high",
    label: "Sonnet High",
    model: "claude-sonnet-5-5",
    effort: "high",
    badgeColor: "#fa9d93",
    costTier: "high",
    costRank: 3,
  },
  "opus-medium": {
    provider: "claude",
    tier: "opus-medium",
    label: "Opus 5.6 Medium",
    model: "claude-opus-5-6",
    effort: "medium",
    badgeColor: "#b498fa",
    costTier: "high",
    costRank: 3,
  },
  "opus-high": {
    provider: "claude",
    tier: "opus-high",
    label: "Opus 5.6 High",
    model: "claude-opus-5-6",
    effort: "high",
    badgeColor: "#b498fa",
    costTier: "premium",
    costRank: 4,
  },
  "opus-xhigh": {
    provider: "claude",
    tier: "opus-xhigh",
    label: "Opus 5.6 XHigh",
    model: "claude-opus-5-6",
    effort: "xhigh",
    badgeColor: "#b498fa",
    costTier: "premium",
    costRank: 4,
  },
  "opus-max": {
    provider: "claude",
    tier: "opus-max",
    label: "Opus 5.6 Max",
    model: "claude-opus-5-6",
    effort: "max",
    badgeColor: "#b498fa",
    costTier: "premium",
    costRank: 5,
  },
  "opus-low": {
    provider: "claude",
    tier: "opus-low",
    label: "Opus 5.6 Low",
    model: "claude-opus-5-6",
    effort: "low",
    badgeColor: "#b498fa",
    costTier: "high",
    costRank: 3,
  },
  "fable-high": {
    provider: "claude",
    tier: "fable-high",
    label: "Fable High",
    model: "claude-fable-5-2",
    effort: "high",
    badgeColor: "#cf98f7",
    costTier: "premium",
    costRank: 5,
  },
  "fable-xhigh": {
    provider: "claude",
    tier: "fable-xhigh",
    label: "Fable XHigh",
    model: "claude-fable-5-2",
    effort: "xhigh",
    badgeColor: "#cf98f7",
    costTier: "premium",
    costRank: 5,
  },
  sim: {
    provider: "mock",
    tier: "sim",
    label: "Mock Simulator",
    model: "mock-sim-1",
    effort: "",
    badgeColor: "#9ca9bf",
    costTier: "free-sim",
    costRank: 0,
  },
};

export function resolveTier(tier, { useMock = false, strict = false } = {}) {
  if (useMock) {
    const mockEntry =
      (Array.isArray(PROVIDER_CATALOG) &&
        PROVIDER_CATALOG.find((c) => c.provider === "mock" || c.tier === "sim")) ||
      TIER_FALLBACKS.sim;
    return {
      provider: mockEntry.provider || "mock",
      model: mockEntry.model || "mock-sim-1",
      effort: mockEntry.effort ?? "",
      tier: mockEntry.tier || "sim",
      label: mockEntry.label || "Mock Simulator",
      costTier: mockEntry.costTier || "free-sim",
    };
  }

  const key = typeof tier === "string" ? tier.trim() : "";
  const catalog = Array.isArray(PROVIDER_CATALOG) ? PROVIDER_CATALOG : [];
  const exact =
    (key && catalog.find((c) => c.tier === key)) ||
    (key && catalog.find((c) => c.model === key)) ||
    (key && TIER_FALLBACKS[key]) ||
    null;

  if (!exact && strict && key) {
    const valid = catalog.map((c) => c.tier).join(", ");
    throw new Error(`Unknown tier "${key}". Supported tiers: ${valid}`);
  }

  const found = exact || catalog[0] || TIER_FALLBACKS["sol-high"];

  return {
    provider: found.provider,
    model: found.model,
    effort: found.effort ?? "",
    tier: found.tier || key || "sol-high",
    label: found.label || found.model,
    costTier: found.costTier || "standard",
  };
}

/**
 * Normalize explicit { tier, provider, model, effort } input.
 * Fixes the real-world bug where callers pass a tier alias (e.g. `model: "sol-xhigh"` or `"fable-high"`)
 * in the `model` field instead of `tier`.
 */
export function resolveRouteSpec({ tier, provider, model, effort } = {}, { useMock = false } = {}) {
  if (useMock) {
    const r = resolveTier("sim", { useMock: true });
    return { provider: r.provider, model: r.model, effort: effort ?? r.effort, tier: r.tier };
  }

  const catalog = Array.isArray(PROVIDER_CATALOG) ? PROVIDER_CATALOG : [];

  // If caller passed a catalog tier name or real model ID inside `model` (e.g. "sol-xhigh" or "claude-fable-5-2"),
  // resolve its provider, effort, and matching tier before falling back.
  if (model && !tier) {
    const asTier = catalog.find((c) => c.tier === model) || TIER_FALLBACKS[model];
    if (asTier && (!provider || provider === asTier.provider)) {
      const resolvedEffort = effort || asTier.effort || "";
      const effortMatch = resolvedEffort === asTier.effort
        ? asTier
        : catalog.find((c) => c.provider === asTier.provider && c.model === asTier.model && c.effort === resolvedEffort);
      return {
        provider: asTier.provider,
        model: asTier.model,
        effort: resolvedEffort,
        tier: effortMatch?.tier || "",
      };
    }

    const byModelAndEffort = effort
      ? catalog.find((c) => c.model === model && (!provider || c.provider === provider) && c.effort === effort)
      : null;
    const byModel = byModelAndEffort || catalog.find((c) => c.model === model && (!provider || c.provider === provider));
    if (byModel) {
      const resolvedEffort = effort || byModel.effort || "";
      const exactTier = byModelAndEffort?.tier || (resolvedEffort === byModel.effort ? byModel.tier : "");
      return {
        provider: byModel.provider,
        model: byModel.model,
        effort: resolvedEffort,
        tier: exactTier,
      };
    }
  }

  if (tier) {
    const resolved = resolveTier(tier, { strict: true });
    const resolvedProvider = provider || resolved.provider;
    const resolvedModel = model || resolved.model;
    const resolvedEffort = effort || resolved.effort || "";
    const exactMatch =
      resolvedProvider === resolved.provider &&
      resolvedModel === resolved.model &&
      resolvedEffort === resolved.effort
        ? resolved
        : catalog.find(
            (c) =>
              c.provider === resolvedProvider &&
              c.model === resolvedModel &&
              c.effort === resolvedEffort,
          );
    return {
      provider: resolvedProvider,
      model: resolvedModel,
      effort: resolvedEffort,
      tier: exactMatch?.tier || "",
    };
  }

  if (provider && model) {
    const exactEffort = effort
      ? catalog.find((c) => c.provider === provider && c.model === model && c.effort === effort)
      : null;
    const defaultMatch = catalog.find((c) => c.provider === provider && c.model === model);
    const resolvedEffort = effort || exactEffort?.effort || defaultMatch?.effort || "";
    const exactTier =
      exactEffort?.tier ||
      (!effort && defaultMatch?.tier ? defaultMatch.tier : "") ||
      (defaultMatch && resolvedEffort === defaultMatch.effort ? defaultMatch.tier : "");
    return {
      provider,
      model,
      effort: resolvedEffort,
      tier: exactTier,
    };
  }

  if (provider && !model) {
    const defaultForProvider = catalog.find((c) => c.provider === provider);
    if (defaultForProvider) {
      return {
        provider: defaultForProvider.provider,
        model: defaultForProvider.model,
        effort: effort || defaultForProvider.effort || "",
        tier: defaultForProvider.tier,
      };
    }
  }

  const fallback = resolveTier("sol-high");
  return {
    provider: provider || fallback.provider,
    model: model || fallback.model,
    effort: effort || fallback.effort || "",
    tier: fallback.tier,
  };
}

function materializeMember(template, { task = "", useMock = false } = {}) {
  const resolved = resolveTier(template.tier, { useMock });
  const taskSuffix = task ? ` Focus area: ${task.trim()}` : "";
  return {
    name: template.name,
    tier: resolved.tier,
    provider: resolved.provider,
    model: resolved.model,
    effort: resolved.effort,
    role: template.role,
    mode: template.mode,
    isolation: template.isolation,
    brief: `${template.brief}${taskSuffix}`.trim(),
  };
}

const PATTERN_TEMPLATES = {
  focused: {
    id: "focused",
    key: "focused",
    name: "Focused 1-AI",
    label: "Focused 1-AI",
    tagline: "Single builder, zero coordination overhead",
    description:
      "One high-focus AI engineer owns the task end-to-end with direct write access and runs verification before signing off.",
    recommendedFor:
      "Well-scoped features, single-module edits, quick bug fixes, CLI utilities, and prototypes.",
    useCases: [
      "Targeted bug fixes",
      "Single-file refactors",
      "Quick scripts or docs",
    ],
    max_rounds: 8,
    max_concurrent: 1,
    kickoffStyle: "first",
    memberTemplates: [
      {
        name: "sol",
        tier: "sol-high",
        role: "builder",
        mode: "write",
        isolation: "inherit",
        brief:
          "Own the task end-to-end: inspect the codebase, implement clean changes, run verification checks, and conclude on the final line once verified.",
      },
    ],
  },
  maker_breaker: {
    id: "maker_breaker",
    key: "maker_breaker",
    name: "Maker ↔ Breaker",
    label: "Maker ↔ Breaker",
    tagline: "3-family adversarial build, attack, harden, and verify",
    description:
      "Cost-optimized 3-family adversarial loop (OpenAI + Anthropic + Google): Sol XHigh implements, Sonnet attacks edge cases, security boundaries, and UX/copy flaws, and Neon independently verifies.",
    recommendedFor:
      "Security hardening, state machines, escrow/billing logic, concurrency bugs, and critical refactors.",
    useCases: [
      "Security & auth hardening",
      "State machines & concurrency",
      "Bug fixes with tricky edge cases",
    ],
    max_rounds: 18,
    max_concurrent: 3,
    kickoffStyle: "maker_first",
    memberTemplates: [
      {
        name: "sol-maker",
        tier: "sol-xhigh",
        role: "maker",
        mode: "write",
        isolation: "inherit",
        brief:
          "Implement the solution cleanly with tests, directly engage @sonnet-breaker on every finding with concrete fixes or counter-evidence, and tag @neon-verifier once hardened.",
      },
      {
        name: "sonnet-breaker",
        tier: "sonnet-high",
        role: "breaker",
        mode: "read",
        isolation: "inherit",
        brief:
          "Adversarially probe the implementation for bugs, race conditions, security flaws, and invariant violations. Send concrete repros and direct questions to @sol-maker, or hand off to @neon-verifier once clean.",
      },
      {
        name: "neon-verifier",
        tier: "neon-high",
        role: "verifier",
        mode: "read",
        isolation: "inherit",
        brief:
          "Independently verify the diff, test evidence, and breaker findings across the full codebase context. Challenge anything weak via @sol-maker or @sonnet-breaker, and conclude only when all checks pass.",
      },
    ],
  },
  review_panel: {
    id: "review_panel",
    key: "review_panel",
    name: "Cross-Model Review Panel",
    label: "Cross-Model Review Panel",
    tagline: "Three families cross-examining read-only with Astra as Chief Architect",
    description:
      "Read-only 3-family audit panel (OpenAI + Google + Anthropic): Neon audits full-context/visual/cross-module correctness, Sonnet audits security, ergonomics, and copy/UX risks, and Astra 6.3 renders the Chief Architect verdict.",
    recommendedFor:
      "PR reviews, security audits, architecture critiques, incident post-mortems, and pre-release checks.",
    useCases: [
      "Code & PR audits",
      "Security & threat reviews",
      "Architecture assessments",
    ],
    max_rounds: 14,
    max_concurrent: 3,
    kickoffStyle: "parallel",
    memberTemplates: [
      {
        name: "neon-auditor",
        tier: "neon-high",
        role: "correctness_reviewer",
        mode: "read",
        isolation: "inherit",
        brief:
          "Audit correctness, edge cases, cross-module context, visual/UI behavior, and test coverage with exact file:line evidence. Ask @sonnet-critic at least one pointed cross-check question and loop in @astra-architect.",
      },
      {
        name: "sonnet-critic",
        tier: "sonnet-high",
        role: "security_reviewer",
        mode: "read",
        isolation: "inherit",
        brief:
          "Audit security boundaries, architecture, API ergonomics, copy/UX, and maintainability risks. Directly challenge or corroborate @neon-auditor and tag @astra-architect.",
      },
      {
        name: "astra-architect",
        tier: "astra-high",
        role: "verifier",
        mode: "read",
        isolation: "inherit",
        brief:
          "Chief Architect verifier: cross-examine claims from @neon-auditor and @sonnet-critic against the actual code, contracts, and tests, resolve disagreements through peer debate, and post the prioritized verdict to conclude.",
      },
    ],
  },
  full_swarm: {
    id: "full_swarm",
    key: "full_swarm",
    name: "Full Parallel Swarm",
    label: "Full Parallel Swarm",
    tagline: "3-family parallel worktree builders + Sonnet breaker + Astra gate",
    description:
      "Cost-optimized 3-family parallel engineering team: Sol XHigh and Neon High build concurrently in isolated git worktrees while Sonnet reviews continuously and Astra 6.3 verifies the final integration gate.",
    recommendedFor:
      "Multi-module features, full-stack builds, large migrations, and greenfield projects with separable slices.",
    useCases: [
      "Multi-module feature builds",
      "Frontend + backend + tests in parallel",
      "Large-scale migrations",
    ],
    max_rounds: 24,
    max_concurrent: 4,
    kickoffStyle: "builders_parallel",
    memberTemplates: [
      {
        name: "sol-core",
        tier: "sol-xhigh",
        role: "core_builder",
        mode: "write",
        isolation: "worktree",
        brief:
          "Build the core backend/data slice cleanly in your isolated worktree, coordinate interface contracts directly with @neon-impl and @sonnet-review on the board, and run targeted tests.",
      },
      {
        name: "neon-impl",
        tier: "neon-high",
        role: "feature_builder",
        mode: "write",
        isolation: "worktree",
        brief:
          "Build the companion feature/UI/integration slice in your isolated worktree, negotiate shared interfaces with @sol-core on the board, and verify end-to-end.",
      },
      {
        name: "sonnet-review",
        tier: "sonnet-high",
        role: "breaker",
        mode: "read",
        isolation: "inherit",
        brief:
          "Continuously review interfaces, edge cases, security seams, and UX across @sol-core and @neon-impl; flag regressions early and tag @astra-lead when ready.",
      },
      {
        name: "astra-lead",
        tier: "astra-xhigh",
        role: "verifier",
        mode: "read",
        isolation: "inherit",
        brief:
          "Chief Architect integration gate: verify contracts, diffs, and acceptance criteria across every slice and review finding, and conclude once clean.",
      },
    ],
  },
  custom: {
    id: "custom",
    key: "custom",
    name: "Custom Team",
    label: "Custom Team",
    tagline: "3-family starter (OpenAI + Anthropic + Google) — customize any seat",
    description:
      "Cost-optimized 3-family starting point (Sol XHigh + Sonnet High + Neon High) to assemble any combination of providers, reasoning tiers, read/write modes, and worktree isolation (swap Sonnet -> Fable/Opus for high-craft writing/taste).",
    recommendedFor:
      "Specialized workflows, bespoke model pairings, editorial/writing swarms, or experimental multi-agent setups.",
    useCases: [
      "Editorial/writing swarms (swap Anthropic seat to Fable/Opus)",
      "Domain-specific specialist teams",
      "Mock simulator testing",
    ],
    max_rounds: 16,
    max_concurrent: 3,
    kickoffStyle: "first",
    memberTemplates: [
      {
        name: "sol",
        tier: "sol-xhigh",
        role: "builder",
        mode: "write",
        isolation: "inherit",
        brief:
          "Implement the requested changes, coordinate directly with @sonnet and @neon, and verify with tests.",
      },
      {
        name: "sonnet",
        tier: "sonnet-high",
        role: "reviewer",
        mode: "read",
        isolation: "inherit",
        brief:
          "Review changes thoroughly, challenge @sol on concrete edge cases and ergonomics, and tag @neon when ready.",
      },
      {
        name: "neon",
        tier: "neon-high",
        role: "verifier",
        mode: "read",
        isolation: "inherit",
        brief:
          "Independently verify full-context correctness, visual/integration impact, and peer findings before concluding.",
      },
    ],
  },
};

function buildPatternEntry(tpl, options = {}) {
  return {
    id: tpl.id,
    key: tpl.key,
    name: tpl.name,
    label: tpl.label,
    tagline: tpl.tagline,
    description: tpl.description,
    recommendedFor: tpl.recommendedFor,
    useCases: [...tpl.useCases],
    max_rounds: tpl.max_rounds,
    max_concurrent: tpl.max_concurrent,
    kickoffStyle: tpl.kickoffStyle,
    members: tpl.memberTemplates.map((m) => materializeMember(m, options)),
  };
}

export const PATTERNS = Object.fromEntries(
  Object.entries(PATTERN_TEMPLATES).map(([key, tpl]) => [
    key,
    buildPatternEntry(tpl),
  ]),
);

export function listPatterns(options = {}) {
  return Object.values(PATTERN_TEMPLATES).map((tpl) =>
    buildPatternEntry(tpl, options),
  );
}

export function getPatternMembers(patternId, options = {}) {
  const tpl = PATTERN_TEMPLATES[patternId] || PATTERN_TEMPLATES.focused;
  return tpl.memberTemplates.map((m) => materializeMember(m, options));
}

const REVIEW_RE =
  /\b(review|audit|inspect|critique|assess|evaluate|code\s*review|pr\s*review|read[- ]?only|due\s*diligence|post[- ]?mortem|diagnos[ei]s?)\b/i;
const WRITE_INTENT_RE =
  /\b(build|implement|create|write|fix|harden|refactor|migrate|rewrite|add|ship|develop)\b/i;
const MAKER_BREAKER_RE =
  /\b(harden|security|vuln(?:erabilit(?:y|ies))?|exploit|state\s*machine|escrow|ledger|billing|payment|auth(?:entication|orization)?|crypt(?:o|ography)?|race\s*condition|concurren(?:cy|t)|deadlock|bug|flak(?:y|iness)|balance|adversarial|edge\s*case|fuzz|invariant|breaker|stress\s*test|red\s*team|regression)\b/i;
const FULL_SWARM_RE =
  /\b(multi[- ]?module|full[- ]?stack|full\s*feature|end[- ]?to[- ]?end|e2e|greenfield|architect(?:ure)?|migrat(?:e|ion)|parallel|platform|microservice|frontend\s+and\s+backend|ui\s+and\s+api|daemon|build\s+a\s+complete|rewrite|from\s+scratch|multiple\s+modules)\b/i;

export function recommendPattern(taskDescription = "", options = {}) {
  const text = String(taskDescription || "").trim();
  const useMock = Boolean(options.useMock);

  let chosen = "focused";
  let rationale =
    "Task appears well-scoped; a single focused builder minimizes coordination overhead while shipping cleanly.";

  if (options.preferPattern && PATTERN_TEMPLATES[options.preferPattern]) {
    chosen = options.preferPattern;
    rationale = `Using explicitly selected "${PATTERN_TEMPLATES[chosen].name}" pattern.`;
  } else if (text.length > 0) {
    const hasReview = REVIEW_RE.test(text);
    const hasWriteIntent = WRITE_INTENT_RE.test(text);
    const hasMakerBreaker = MAKER_BREAKER_RE.test(text);
    const hasFullSwarm = FULL_SWARM_RE.test(text);
    const bulletCount = (text.match(/(^|\n)\s*[-*•\d]+[.)]?\s+/g) || []).length;

    if (hasReview && !hasWriteIntent) {
      chosen = "review_panel";
      rationale =
        "Detected review/audit intent without write requirements; recommending a read-only cross-model review panel for independent multi-perspective findings.";
    } else if (hasMakerBreaker && !hasFullSwarm) {
      chosen = "maker_breaker";
      rationale =
        "Detected hardening, correctness, security, state-machine, or bug/balance risk; recommending Maker ↔ Breaker so an adversarial peer attacks invariants before sign-off.";
    } else if (hasFullSwarm || bulletCount >= 4) {
      chosen = "full_swarm";
      rationale =
        "Detected multi-module or full-feature scope; recommending Full Parallel Swarm with isolated git worktrees and dedicated review + verification.";
    } else if (hasMakerBreaker) {
      chosen = "maker_breaker";
      rationale =
        "Detected adversarial hardening or critical invariant constraints; recommending Maker ↔ Breaker for tight build-and-attack cycles.";
    } else if (hasReview) {
      chosen = "review_panel";
      rationale =
        "Detected audit/review focus; recommending Cross-Model Review Panel for independent correctness and security perspectives.";
    }
  }

  const tpl = PATTERN_TEMPLATES[chosen];
  const members = tpl.memberTemplates.map((m) =>
    materializeMember(m, { task: text, useMock }),
  );

  return {
    pattern: chosen,
    rationale,
    max_rounds: options.max_rounds ?? tpl.max_rounds,
    max_concurrent: options.max_concurrent ?? tpl.max_concurrent,
    members,
  };
}
