/* ==========================================================================
   Cross-Swarm Web UI Controller (Zero-dependency ES2022)
   Integrates with /api/* REST + SSE endpoints and window.CrossSwarmGraph
   ========================================================================== */


import "./graph.js";
import {
  buildBlindIdentityMap as createBlindMap, escapeHtml, formatMessageBody,
  formatMessagePreview, getBoardChannels, getCandidatePresentation,
} from "./board-presentation.js";

(() => {
  "use strict";

  const THEME_STORAGE_KEY = "cross-swarm-theme";
  const SWARM_STORAGE_KEY = "cross-swarm-active-id";
  const DENSITY_STORAGE_KEY = "cross-swarm-inspector-mode";
  const LONG_POST_CHARS = 2200;
  const LONG_POST_LINES = 24;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const scrollBehavior = () => reducedMotion.matches ? "auto" : "smooth";
  const GROUP_WINDOW_MS = 5 * 60 * 1000;
  const POLL_INTERVAL_MS = 3000;
  const TABS = ["overview", "board", "members", "graph", "raw"];

  const PROVIDER_INFO = {
    agy: { label: "Antigravity", short: "AGY", order: 1 },
    gemini: { label: "Gemini CLI", short: "Gemini", order: 2 },
    codex: { label: "OpenAI Codex", short: "Codex", order: 3 },
    claude: { label: "Claude Code", short: "Claude", order: 4 },
    grok: { label: "Grok Build", short: "Grok", order: 5 },
    opencode: { label: "OpenCode CLI", short: "OpenCode", order: 6 },
    openai: { label: "OpenAI API", short: "OpenAI", order: 7 },
    cli: { label: "Custom CLI", short: "CLI", order: 8 },
    mock: { label: "Mock", short: "Mock", order: 90 },
    human: { label: "Coordinator", short: "You", order: 99 },
  };

  const BUILTIN_PROVIDER_KEYS = new Set([
    "agy",
    "gemini",
    "codex",
    "claude",
    "grok",
    "opencode",
    "mock",
  ]);

  const PROVIDER_PRESETS = {
    "brutal-kimi": {
      type: "openai",
      id: "brutal-kimi",
      label: "Brutal AI · Kimi K3.1 Pro",
      model: "kimi-k3.1-pro-uncensored",
      base_url: "https://xfield.cloud.brutal.ai/api/v1",
      api_key_env: "CROSS_SWARM_PROVIDER_BRUTAL_KIMI_API_KEY",
    },
    ollama: {
      type: "openai",
      id: "ollama",
      label: "Ollama Local",
      model: "qwen3:32b",
      base_url: "http://127.0.0.1:11434/v1",
      api_key_env: "",
    },
    lmstudio: {
      type: "openai",
      id: "lmstudio",
      label: "LM Studio",
      model: "local-model",
      base_url: "http://127.0.0.1:1234/v1",
      api_key_env: "",
    },
    openrouter: {
      type: "openai",
      id: "openrouter",
      label: "OpenRouter",
      model: "anthropic/claude-sonnet-4",
      base_url: "https://openrouter.ai/api/v1",
      api_key_env: "CROSS_SWARM_PROVIDER_OPENROUTER_API_KEY",
    },
    vllm: {
      type: "openai",
      id: "vllm",
      label: "vLLM Local",
      model: "meta-llama/Llama-3.3-70B-Instruct",
      base_url: "http://127.0.0.1:8000/v1",
      api_key_env: "CROSS_SWARM_PROVIDER_VLLM_API_KEY",
    },
    "custom-cli": {
      type: "cli",
      id: "custom-cli",
      label: "Custom CLI Agent",
      model: "default",
      command: "my-agent-cli",
      args: ["--non-interactive"],
      mode: "write",
    },
  };

  const SAFE_API_KEY_ENV_RE = /^CROSS_SWARM_PROVIDER_[A-Z0-9_]+_API_KEY$/;
  const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
  const RESERVED_PROVIDER_IDS = new Set([
    "agy",
    "claude",
    "codex",
    "gemini",
    "grok",
    "opencode",
    "human",
    "mock",
    "constructor",
    "prototype",
    "__proto__",
  ]);
  const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  const SECRET_VALUE_HINT_RE = /^(?:sk-|sk_|gsk_|xai-|AIza|ghp_|gho_|glpat-|Bearer\s)/i;

  const app = {
    meta: { providers: {}, catalog: [], patterns: [], homeDir: "", worker_mcp_profiles: [] },
    swarms: [],
    activeSwarmId: null,
    snapshot: null,
    activeTab: "board",
    advanced: false,
    inspectOnce: false,

    // SSE + fallback polling
    sse: null,
    sseState: "idle",
    sseRetryDelay: 1000,
    sseReconnectTimer: null,
    pollTimer: null,
    swarmListTimer: null,

    // Board state
    boardSearch: "",
    boardChannel: "",
    sendChannel: "main",
    drafts: new Map(),
    sendingDrafts: new Set(),
    sendChannelBySwarm: new Map(),
    boardRenderKey: "",
    boardMemberFilters: new Set(),
    boardFiltersOpen: false,
    followLatest: true,
    unseenCount: 0,
    expandedSeqs: new Set(),
    lastFilterSig: "",
    lastSwarmSelectSig: "",
    globalAlerts: [],

    // Sealed / Blind / Bake-Off state
    blindModeBySwarm: new Map(),
    blindAliasesBySwarm: new Map(),
    pendingReveal: false,
    revealingSwarm: false,
    bakeoffReport: null,
    bakeoffReportSwarmId: null,
    bakeoffReportAnonymized: null,
    bakeoffLoading: false,
    bakeoffEvaluating: false,
    bakeoffExpandedDiffs: new Set(),
    pendingApplyKey: null,
    bakeoffRequest: null,
    applyingBakeoffs: new Set(),

    // Members & GC state
    showKilled: false,
    pendingRemoval: null,
    addDrawerOpen: false,
    addMemberAllowMcp: new Set(),
    gcDrawerOpen: false,
    gcRunning: false,
    gcLastResult: null,

    // Graph state
    graphMounted: false,
    graphDirty: false,

    // Raw & Telemetry state
    rawFile: "members",
    rawData: null,
    rawSwarmId: null,
    rawStale: false,
    rawLoading: false,

    // New Swarm modal state
    modalOpen: false,
    launchMode: "standard",
    selectedPatternId: "maker_breaker",
    modalLineup: [],
    launchDrafts: new Map(),
    launchSubstitutions: [],
    lastFocusBeforeModal: null,

    // Providers Management Drawer state
    providersDrawerOpen: false,
    configuredProviders: [],
    providersConfigError: null,
    providerFormType: "openai",
    editingProviderId: null,
    pendingProviderDeletes: new Map(),
    providerTestResults: new Map(),
    testingProviderIds: new Set(),
    lastFocusBeforeDrawer: null,

    // Theme
    hostThemed: false,
  };

  // --------------------------------------------------------------------------
  // DOM References
  // --------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  const dom = {
    swarmSelect: $("swarm-select"),
    swarmSwitcher: $("swarm-switcher"),
    swarmSearch: $("swarm-search"),
    swarmStatusFilter: $("swarm-status-filter"),
    swarmPickerList: $("swarm-picker-list"),
    chromeMore: $("chrome-more"),
    btnDensity: $("btn-density"),
    btnDensityMenu: $("btn-density-menu"),
    btnMobilePause: $("btn-mobile-pause"),
    blindNotice: $("blind-notice"),
    titleEditor: $("title-editor"),
    swarmTitleBtn: $("swarm-title-btn"),
    swarmTitleText: $("swarm-title-text"),
    swarmTitleInput: $("swarm-title-input"),
    btnPauseResume: $("btn-pause-resume"),
    btnProviders: $("btn-providers"),
    providersCountBadge: $("providers-count-badge"),
    btnRunDemo: $("btn-run-demo"),
    btnNewSwarm: $("btn-new-swarm"),
    btnTheme: $("btn-theme"),

    providerAlertBanner: $("provider-alert-banner"),

    tablist: $("main-tablist"),
    tabButtons: Array.from(document.querySelectorAll('#main-tablist [role="tab"]')),
    overviewBadge: $("badge-overview"),
    boardBadge: $("badge-board"),
    panels: {
      overview: $("panel-overview"),
      board: $("panel-board"),
      members: $("panel-members"),
      graph: $("panel-graph"),
      raw: $("panel-raw"),
    },

    emptyState: $("empty-state"),
    emptyProviders: $("empty-providers"),
    emptyBtnNew: $("empty-btn-new"),
    emptyBtnDemo: $("empty-btn-demo"),
    emptyBtnProviders: $("empty-btn-providers"),

    // Overview
    overviewHero: $("overview-hero"),
    overviewAlerts: $("overview-alerts"),
    overviewBakeoff: $("overview-bakeoff"),
    overviewWorkers: $("overview-workers-section"),
    overviewLatest: $("overview-latest"),

    // Board
    boardSearch: $("board-search"),
    boardFilterToggle: $("board-filter-toggle"),
    boardFilterCount: $("board-filter-count"),
    boardFilterPanel: $("board-filter-panel"),
    boardChannelSelect: $("board-channel-select"),
    boardMemberFilters: $("board-member-filters"),
    boardClearFilters: $("board-clear-filters"),
    boardBlindBtn: $("board-blind-btn"),
    boardRevealBtn: $("board-reveal-btn"),
    boardGoal: $("board-goal"),
    boardFeed: $("board-feed"),
    btnJumpLatest: $("btn-jump-latest"),
    jumpLatestLabel: $("jump-latest-label"),
    boardSealedHint: $("board-sealed-hint"),
    mentionSuggestions: $("board-mention-suggestions"),
    boardTargetChannel: $("board-target-channel"),
    boardSendTarget: $("board-send-target"),
    boardComposerInput: $("board-composer-input"),
    boardComposerSend: $("board-composer-send"),

    // Members & GC
    membersSummaryCount: $("members-summary-count"),
    toggleShowKilled: $("toggle-show-killed"),
    killedCountLabel: $("killed-count-label"),
    btnToggleGc: $("btn-toggle-gc"),
    gcDrawer: $("gc-drawer"),
    btnCloseGc: $("btn-close-gc"),
    gcScope: $("gc-scope"),
    gcForce: $("gc-force"),
    btnRunGc: $("btn-run-gc"),
    gcResults: $("gc-results"),
    btnToggleAddMember: $("btn-toggle-add-member"),
    addMemberDrawer: $("add-member-drawer"),
    btnCloseAddMember: $("btn-close-add-member"),
    addMemberName: $("add-member-name"),
    addMemberRoute: $("add-member-route"),
    addMemberRouteHint: $("add-member-route-hint"),
    addMemberRole: $("add-member-role"),
    addMemberMode: $("add-member-mode"),
    addMemberIsolation: $("add-member-isolation"),
    addMemberMcpField: $("add-member-mcp-field"),
    addMemberMcpList: $("add-member-mcp-list"),
    addMemberBrief: $("add-member-brief"),
    addMemberWake: $("add-member-wake"),
    btnSubmitAddMember: $("btn-submit-add-member"),
    membersGrid: $("members-grid"),

    // Graph
    graphHost: $("graph-host"),

    // Raw & Telemetry
    telemetryUpdatedLabel: $("telemetry-updated-label"),
    telemetryTbody: $("telemetry-tbody"),
    telemetryTfoot: $("telemetry-tfoot"),
    rawSubtabs: $("raw-subtabs"),
    rawMetaInfo: $("raw-meta-info"),
    btnRawRefresh: $("btn-raw-refresh"),
    btnRawCopy: $("btn-raw-copy"),
    rawCodeView: $("raw-code-view"),

    // New Swarm Modal
    modal: $("new-swarm-modal"),
    modalCloseBtn: $("modal-close-btn"),
    modalCancelBtn: $("modal-cancel-btn"),
    modalLaunchBtn: $("modal-launch-btn"),
    newSwarmForm: $("new-swarm-form"),
    launchModeTabs: $("launch-mode-tabs"),
    launchModeBanner: $("launch-mode-banner"),
    modalPatternSection: $("modal-pattern-section"),
    presetGrid: $("preset-grid"),
    btnAutoRecommend: $("btn-auto-recommend"),
    recommendRationale: $("recommend-rationale"),
    newSwarmTitle: $("new-swarm-title"),
    newSwarmGoal: $("new-swarm-goal"),
    newSwarmCwd: $("new-swarm-cwd"),
    newSwarmRounds: $("new-swarm-rounds"),
    newSwarmConcurrent: $("new-swarm-concurrent"),
    newSwarmBudget: $("new-swarm-budget"),
    newSwarmFailover: $("new-swarm-failover"),
    modalBakeoffSection: $("modal-bakeoff-section"),
    newSwarmCheckCmd: $("new-swarm-check-cmd"),
    newSwarmAdvCmd: $("new-swarm-adv-cmd"),
    newSwarmFrozenPaths: $("new-swarm-frozen-paths"),
    newSwarmEvidenceTimeout: $("new-swarm-evidence-timeout"),
    newSwarmInitialBrief: $("new-swarm-initial-brief"),
    newSwarmUseMock: $("new-swarm-use-mock"),
    newSwarmAutostart: $("new-swarm-autostart"),
    newSwarmCompactPacket: $("new-swarm-compact-packet"),
    launchSettingsSummary: $("launch-settings-summary"),
    launchRouteSummary: $("launch-route-summary"),
    lineupGuardrailNote: $("lineup-guardrail-note"),
    btnAddLineupRow: $("btn-add-lineup-row"),
    lineupList: $("lineup-list"),

    // Providers Drawer
    providersDrawer: $("providers-drawer"),
    providersDrawerClose: $("providers-drawer-close"),
    btnProvidersRefresh: $("btn-providers-refresh"),
    providersConfigError: $("providers-config-error"),
    providersList: $("providers-list"),
    providerForm: $("provider-form"),
    providerFormTitle: $("provider-form-title"),
    btnProviderFormReset: $("btn-provider-form-reset"),
    providerPresets: $("provider-presets"),
    providerTypeTabs: $("provider-type-tabs"),
    provId: $("prov-id"),
    provLabel: $("prov-label"),
    provModel: $("prov-model"),
    provOpenaiFields: $("prov-openai-fields"),
    provBaseUrl: $("prov-base-url"),
    provApiKeyEnv: $("prov-api-key-env"),
    provCliFields: $("prov-cli-fields"),
    provCommand: $("prov-command"),
    provArgs: $("prov-args"),
    provMode: $("prov-mode"),
    providerFormError: $("provider-form-error"),
    providerFormStatus: $("provider-form-status"),
    btnProviderSave: $("btn-provider-save"),

    toastRegion: $("toast-region"),
  };

  // --------------------------------------------------------------------------
  // Utilities & XSS-Safe Escaping
  // --------------------------------------------------------------------------
  // Reuse rendered controls across unchanged updates and keep open row details.
  const renderedHtml = new WeakMap();
  function setHtml(element, html) {
    if (!element || renderedHtml.get(element) === html) return;
    let focused = document.activeElement;
    const attributes = focused && element.contains(focused)
      ? Array.from(focused.attributes).filter(({ name }) => name.startsWith("data-") || name === "id")
      : [];
    const openKeys = Array.from(element.querySelectorAll("details[open][data-preserve-key]"), (node) => node.dataset.preserveKey);
    element.innerHTML = html;
    renderedHtml.set(element, html);
    for (const key of openKeys) {
      const details = element.querySelector(`[data-preserve-key="${CSS.escape(key)}"]`);
      if (details) details.open = true;
    }
    if (attributes.length) {
      const selector = attributes.map(({ name, value }) => `[${name}="${CSS.escape(value)}"]`).join("");
      focused = element.querySelector(selector);
      if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
  }

  function providerMeta(provider) {
    const key = String(provider || "mock").toLowerCase();
    if (PROVIDER_INFO[key]) return PROVIDER_INFO[key];
    const configured = (app.configuredProviders || []).find(
      (c) => String(c.id || "").toLowerCase() === key,
    );
    if (configured) {
      const lbl = configured.label || configured.id;
      return {
        label: lbl,
        short: lbl,
        order: configured.type === "cli" ? 25 : 20,
        type: configured.type || "openai",
      };
    }
    const probe = app.meta.providers?.[key] || app.meta.providers?.[provider];
    if (probe?.label) {
      return {
        label: probe.label,
        short: probe.label,
        order: 30,
        type: probe.type || "",
      };
    }
    return {
      label: key ? key.charAt(0).toUpperCase() + key.slice(1) : "Unknown",
      short: key || "?",
      order: 50,
    };
  }

  function providerStyleAttr(provider) {
    const key = String(provider || "").toLowerCase();
    if (
      key === "agy" ||
      key === "gemini" ||
      key === "codex" ||
      key === "claude" ||
      key === "grok" ||
      key === "opencode" ||
      key === "openai" ||
      key === "cli" ||
      key === "mock" ||
      key === "human"
    ) {
      return "";
    }
    const configured = (app.configuredProviders || []).find(
      (c) => String(c.id || "").toLowerCase() === key,
    );
    const cat = (app.meta.catalog || []).find(
      (c) => String(c.provider || "").toLowerCase() === key && c.badgeColor,
    );
    if (cat?.badgeColor && /^#[0-9a-fA-F]{3,8}$/.test(cat.badgeColor)) {
      return ` style="--prov-color:${escapeHtml(cat.badgeColor)}"`;
    }
    if (configured?.type === "cli") {
      return ' style="--prov-color:var(--prov-cli)"';
    }
    return ' style="--prov-color:var(--prov-openai)"';
  }

  function normalizeConfiguredList(raw) {
    if (Array.isArray(raw)) {
      return raw.filter((item) => item && typeof item === "object" && item.id);
    }
    if (raw && typeof raw === "object") {
      return Object.entries(raw)
        .filter(([, v]) => v && typeof v === "object")
        .map(([id, v]) => ({ id, ...v }));
    }
    return [];
  }

  function parseCliArgsInput(raw) {
    const text = String(raw || "").trim();
    if (!text) return [];
    if (text.includes("\n")) {
      return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    const tokens = [];
    let current = "";
    let quote = null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else if (ch === "\\" && quote === '"' && i + 1 < text.length) {
          current += text[++i];
        } else {
          current += ch;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = "";
        }
      } else {
        current += ch;
      }
    }
    if (current) tokens.push(current);
    return tokens;
  }

  function formatCliArgsForInput(args) {
    if (!Array.isArray(args) || args.length === 0) return "";
    return args.join("\n");
  }

  function formatTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(2)}k`;
    return String(Math.round(num));
  }

  function formatDuration(ms) {
    const num = Math.max(0, Number(ms) || 0);
    if (num === 0) return "0s";
    if (num < 1000) return `${Math.round(num)}ms`;
    const sec = num / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${rem}s`;
  }

  function formatShortTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
    if (diffSec < 5) return "just now";
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return d.toLocaleDateString();
  }

  function computeProviderTotalsClient(state) {
    const totals = {};
    const ensure = (p) => {
      if (!totals[p]) {
        totals[p] = {
          provider: p,
          members: 0,
          turns: 0,
          input: 0,
          cache_read: 0,
          output: 0,
          non_cached: 0,
          wall_ms: 0,
        };
      }
      return totals[p];
    };
    for (const m of Object.values(state?.members || {})) {
      const p = m.provider || "mock";
      ensure(p).members += 1;
      const usageEntries = m.provider_usage && typeof m.provider_usage === "object"
        ? Object.entries(m.provider_usage)
        : [];
      if (usageEntries.length > 0) {
        for (const [prov, u] of usageEntries) {
          const entry = ensure(prov);
          const input = Number(u.input) || 0;
          const cacheRead = Number(u.cache_read) || 0;
          entry.turns += Number(u.board_turns ?? u.turns) || 0;
          entry.input += input;
          entry.cache_read += cacheRead;
          entry.output += Number(u.output) || 0;
          entry.non_cached += Math.max(0, input - cacheRead);
          entry.wall_ms += Number(u.wall_ms) || 0;
        }
      } else {
        const entry = ensure(p);
        const tokens = m.tokens || {};
        const input = Number(tokens.input) || 0;
        const cacheRead = Number(tokens.cache_read) || 0;
        entry.turns += Number(m.board_turns ?? m.turns) || 0;
        entry.input += input;
        entry.cache_read += cacheRead;
        entry.output += Number(tokens.output) || 0;
        entry.non_cached += Math.max(0, input - cacheRead);
        entry.wall_ms += Number(m.wall_ms) || 0;
      }
    }
    return totals;
  }

  function getPatternLabel(patternId) {
    const found = (app.meta.patterns || []).find(
      (p) => p.id === patternId || p.key === patternId,
    );
    return found ? found.name || found.label : patternId || "custom";
  }

  function countWorkerTurns(state) {
    return Object.values(state?.members || {})
      .filter((m) => m.name !== "coordinator" && m.provider !== "human")
      .reduce((sum, m) => sum + (Number(m.board_turns ?? m.turns) || 0), 0);
  }

  function expectedApiKeyEnv(providerId) {
    return `CROSS_SWARM_PROVIDER_${String(providerId || "").toUpperCase().replace(/-/g, "_")}_API_KEY`;
  }

  function getProviderCapabilities(providerId) {
    const key = String(providerId || "").toLowerCase();
    const probe = app.meta.providers?.[providerId] || app.meta.providers?.[key];
    if (probe?.capabilities && typeof probe.capabilities === "object") {
      return {
        chat_only: Boolean(probe.capabilities.chat_only),
        write_cli: Boolean(probe.capabilities.write_cli),
        worktree: Boolean(probe.capabilities.worktree),
        bakeoff_eligible: Boolean(probe.capabilities.bakeoff_eligible),
        failover_eligible: Boolean(probe.capabilities.failover_eligible),
        mcp_profiles: Boolean(probe.capabilities.mcp_profiles),
      };
    }
    const configured = (app.configuredProviders || []).find(
      (c) => String(c.id || "").toLowerCase() === key,
    );
    if (configured) {
      if (configured.type === "openai") {
        return {
          chat_only: true,
          write_cli: false,
          worktree: false,
          bakeoff_eligible: false,
          failover_eligible: false,
          mcp_profiles: false,
        };
      }
      const isWriteCli = configured.mode !== "read";
      return {
        chat_only: false,
        write_cli: isWriteCli,
        worktree: true,
        bakeoff_eligible: isWriteCli,
        failover_eligible: false,
        mcp_profiles: false,
      };
    }
    if (key === "human") {
      return {
        chat_only: true,
        write_cli: false,
        worktree: false,
        bakeoff_eligible: false,
        failover_eligible: false,
        mcp_profiles: false,
      };
    }
    return {
      chat_only: false,
      write_cli: true,
      worktree: true,
      bakeoff_eligible: true,
      failover_eligible: key !== "mock",
      mcp_profiles: key === "claude" || key === "codex",
    };
  }

  function isChatOnlyProvider(providerId) {
    return getProviderCapabilities(providerId).chat_only;
  }

  function supportsMcpProfiles(providerId) {
    return getProviderCapabilities(providerId).mcp_profiles;
  }

  function isBakeoffEligibleProvider(providerId) {
    return getProviderCapabilities(providerId).bakeoff_eligible;
  }

  function getConfiguredProviderEntry(providerId) {
    const key = String(providerId || "").toLowerCase();
    return (app.configuredProviders || []).find(
      (c) => String(c.id || "").toLowerCase() === key,
    ) || null;
  }

  function renderCapabilityBadgesHtml(providerId, available = true) {
    if (!available) return "";
    const caps = getProviderCapabilities(providerId);
    const pills = [];
    if (caps.chat_only) {
      pills.push('<span class="pill pill-cap-chat" title="Chat-only HTTP API: read mode & inherit workspace only">Chat-Only</span>');
    } else if (caps.write_cli) {
      pills.push('<span class="pill pill-cap-write" title="Full tool-calling coding CLI">Write CLI</span>');
    } else {
      pills.push('<span class="pill pill-cap-read" title="Read-only CLI">Read CLI</span>');
    }
    if (caps.bakeoff_eligible) {
      pills.push('<span class="pill pill-cap-bakeoff" title="Eligible for Worktree Bake-Off tournaments">Bake-Off Ready</span>');
    }
    if (caps.mcp_profiles) {
      pills.push('<span class="pill pill-cap-mcp" title="Supports opt-in worker-mcp.json profiles">MCP Profiles</span>');
    }
    return pills.join("");
  }

  function renderMcpCheckboxesHtml({ provider, mode, selected = [], contextAttr = "" }) {
    if (!supportsMcpProfiles(provider)) {
      return `<span class="mcp-disabled-note">Worker MCP disabled for ${escapeHtml(providerMeta(provider).short)} (Claude / Codex only)</span>`;
    }
    const profiles = Array.isArray(app.meta.worker_mcp_profiles)
      ? app.meta.worker_mcp_profiles
      : [];
    if (profiles.length === 0) {
      return '<span class="mcp-disabled-note">No profiles defined in <code class="inline-code">~/.cross-swarm/worker-mcp.json</code></span>';
    }
    const selectedSet = new Set(Array.isArray(selected) ? selected : []);
    return profiles
      .map((p) => {
        const id = String(p.id || "");
        const readSafe = Boolean(p.read_safe);
        const disabled = mode === "read" && !readSafe;
        const checked = !disabled && selectedSet.has(id);
        const title = disabled
          ? `Profile "${id}" has read_safe: false and requires write mode`
          : readSafe
            ? `Read-safe MCP profile "${id}"`
            : `Write-mode MCP profile "${id}"`;
        return `<label class="mcp-chip-check${disabled ? " is-disabled" : ""}" title="${escapeHtml(title)}">
          <input type="checkbox" name="worker-mcp" value="${escapeHtml(id)}" ${contextAttr}${checked ? " checked" : ""}${disabled ? " disabled" : ""} />
          <span>${escapeHtml(id)}</span>
          <span class="pill">${readSafe ? "read-safe" : "write-only"}</span>
        </label>`;
      })
      .join("");
  }

  function isBlindCapable(state = app.snapshot?.state) {
    return Boolean(state && (state.phase || state.bakeoff));
  }

  function isBlindModeActive(state = app.snapshot?.state) {
    if (!isBlindCapable(state)) return false;
    const saved = app.blindModeBySwarm.get(state.id);
    if (saved !== undefined) return Boolean(saved);
    return Boolean(state.bakeoff);
  }


  function blindAliasesFor(swarmId) {
    if (!app.blindAliasesBySwarm.has(swarmId)) {
      app.blindAliasesBySwarm.set(swarmId, { members: new Map(), channels: new Map() });
    }
    return app.blindAliasesBySwarm.get(swarmId);
  }

  function buildBlindIdentityMap(state) {
    const providers = Object.fromEntries(Object.values(state?.members || {}).map(({ provider }) => [
      provider, [providerMeta(provider).label, providerMeta(provider).short],
    ]));
    return createBlindMap(state, app.snapshot?.blind_aliases || [], providers, blindAliasesFor(state.id).members);
  }

  function displayMemberName(name, state, blindMap) {
    if (!blindMap) return name;
    return blindMap.toBlind.get(name) ?? (
      name === "coordinator" || name === "system" || state?.members?.[name]?.provider === "human" ? name : "Candidate"
    );
  }

  function maskTextForBlind(text, blindMap) {
    const value = String(text ?? "");
    return blindMap ? blindMap.mask(value) : value;
  }

  function advancedDetails(state = app.snapshot?.state) {
    return app.advanced && !isBlindModeActive(state);
  }

  function providerDot(provider, blind = false, alias = "Identity hidden") {
    const label = blind ? alias : providerMeta(provider).label;
    return `<span class="provider-dot" role="img" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" data-provider="${escapeHtml(blind ? "neutral" : provider)}"${blind ? "" : providerStyleAttr(provider)}></span>`;
  }

  function formatDiffHtml(patchText) {
    const lines = String(patchText || "").split(/\r?\n/);
    return lines
      .map((line) => {
        const esc = escapeHtml(line);
        let cls = "";
        if (line.startsWith("+") && !line.startsWith("+++")) {
          cls = " diff-line-add";
        } else if (line.startsWith("-") && !line.startsWith("---")) {
          cls = " diff-line-del";
        } else if (line.startsWith("@@") || line.startsWith("diff --git")) {
          cls = " diff-line-hunk";
        }
        return `<span class="diff-line${cls}">${esc || " "}</span>`;
      })
      .join("");
  }

  function parseFrozenPathsInput(raw) {
    return String(raw || "")
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function showToast(message, kind = "info", durationMs = 4200) {
    if (!dom.toastRegion) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.dataset.kind = kind;
    el.setAttribute("role", kind === "error" ? "alert" : "status");

    const text = document.createElement("span");
    text.textContent = String(message || "");

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.setAttribute("aria-label", "Dismiss notification");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => el.remove());

    el.append(text, closeBtn);
    dom.toastRegion.appendChild(el);

    if (durationMs > 0) {
      setTimeout(() => {
        if (el.isConnected) el.remove();
      }, durationMs);
    }
  }

  async function apiFetch(path, options = {}) {
    const init = {
      method: options.method || "GET",
      headers: { Accept: "application/json", ...(options.headers || {}) },
    };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, init);
    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      data = await res.json().catch(() => null);
    } else {
      const txt = await res.text().catch(() => "");
      data = txt ? { error: txt } : null;
    }
    if (!res.ok) {
      const msg = data?.error || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return data;
  }

  // --------------------------------------------------------------------------
  // Dual-Surface Theming (Antigravity Host Vars + Dark / Light Toggle)
  // --------------------------------------------------------------------------
  function detectHostThemeVars() {
    try {
      const cs = getComputedStyle(document.documentElement);
      const hostBg = cs.getPropertyValue("--background").trim();
      const hostFg = cs.getPropertyValue("--foreground").trim();
      return Boolean(hostBg && hostFg);
    } catch {
      return false;
    }
  }

  function getEffectiveTheme() {
    const explicit = document.documentElement.dataset.theme;
    if (explicit === "light" || explicit === "dark") return explicit;
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum =
          (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) /
          255;
        return lum > 0.55 ? "light" : "dark";
      }
    } catch {
      // ignore
    }
    return "dark";
  }

  function applyTheme(theme, persist = false) {
    if (theme === "dark" || theme === "light") {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
      if (persist) {
        try {
          localStorage.setItem(THEME_STORAGE_KEY, theme);
        } catch {
          // ignore
        }
      }
    } else {
      delete document.documentElement.dataset.theme;
      document.documentElement.style.colorScheme = "";
    }
    const eff = getEffectiveTheme();
    if (dom.btnTheme) {
      dom.btnTheme.title =
        eff === "dark" ? "Switch to Light theme" : "Switch to Dark theme";
      dom.btnTheme.setAttribute("aria-pressed", eff === "light" ? "true" : "false");
    }
    syncGraphTheme();
  }

  function initTheme() {
    app.hostThemed = detectHostThemeVars();
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      saved = null;
    }
    if (saved === "dark" || saved === "light") {
      applyTheme(saved, false);
    } else if (app.hostThemed) {
      // Adopt Antigravity sidecar CSS custom properties automatically
      applyTheme(null, false);
    } else {
      const systemTheme = window.matchMedia("(prefers-color-scheme: light)");
      const update = () => applyTheme(systemTheme.matches ? "light" : "dark");
      update();
      systemTheme.addEventListener("change", () => {
        if (!localStorage.getItem(THEME_STORAGE_KEY)) update();
      });
    }
  }

  function toggleTheme() {
    const next = getEffectiveTheme() === "dark" ? "light" : "dark";
    applyTheme(next, true);
  }

  // --------------------------------------------------------------------------
  // SSE Connection + Auto-Reconnect + Fallback Polling
  // --------------------------------------------------------------------------
  function setSseState(state) {
    app.sseState = state;
    renderProviderAlertBanner();
  }

  function closeStream() {
    if (app.sse) {
      app.sse.close();
      app.sse = null;
    }
    if (app.sseReconnectTimer) {
      clearTimeout(app.sseReconnectTimer);
      app.sseReconnectTimer = null;
    }
    stopFallbackPolling();
  }

  function startFallbackPolling(swarmId) {
    if (app.pollTimer) return;
    app.pollTimer = setInterval(async () => {
      if (app.activeSwarmId !== swarmId || app.sseState === "connected") {
        stopFallbackPolling();
        return;
      }
      try {
        const snap = await apiFetch(`./api/swarms/${encodeURIComponent(swarmId)}`);
        if (app.activeSwarmId === swarmId && snap) {
          applyFullSnapshot(snap);
        }
      } catch {
        // Silent retry on next interval
      }
    }, POLL_INTERVAL_MS);
  }

  function stopFallbackPolling() {
    if (app.pollTimer) {
      clearInterval(app.pollTimer);
      app.pollTimer = null;
    }
  }

  function connectStream(swarmId) {
    closeStream();
    if (!swarmId) {
      setSseState("idle");
      return;
    }

    if (typeof EventSource === "undefined") {
      setSseState("polling");
      startFallbackPolling(swarmId);
      return;
    }

    setSseState("connecting");
    const url = `./api/swarms/${encodeURIComponent(swarmId)}/stream`;
    const es = new EventSource(url);
    app.sse = es;

    es.onopen = () => {
      if (app.sse !== es) return;
      app.sseRetryDelay = 1000;
      stopFallbackPolling();
      setSseState("connected");
    };

    const parseData = (ev) => {
      try {
        return JSON.parse(ev.data);
      } catch {
        return null;
      }
    };

    es.addEventListener("snapshot", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) applyFullSnapshot(data);
    });

    es.addEventListener("message", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) handleSseMessage(data);
    });

    es.addEventListener("member", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) handleSseMember(data);
    });

    es.addEventListener("activity", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) handleSseActivity(data);
    });

    es.addEventListener("status", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) handleSseStatus(data);
    });

    es.addEventListener("alert", (ev) => {
      if (app.sse !== es || app.activeSwarmId !== swarmId) return;
      const data = parseData(ev);
      if (data) handleSseAlert(data);
    });

    es.onerror = () => {
      if (app.sse !== es) return;
      es.close();
      app.sse = null;
      if (app.activeSwarmId !== swarmId) return;

      setSseState("polling");
      startFallbackPolling(swarmId);

      const delay = app.sseRetryDelay;
      app.sseRetryDelay = Math.min(15000, Math.round(app.sseRetryDelay * 1.8));
      app.sseReconnectTimer = setTimeout(() => {
        if (app.activeSwarmId === swarmId) {
          setSseState("reconnecting");
          connectStream(swarmId);
        }
      }, delay);
    };
  }

  // --------------------------------------------------------------------------
  // Snapshot & Incremental SSE Event Handlers
  // --------------------------------------------------------------------------
  function applyFullSnapshot(snap) {
    const prevHead = app.snapshot?.head ?? 0;
    const sameSwarm = app.snapshot?.state?.id === snap.state?.id;
    app.snapshot = {
      state: snap.state,
      messages: Array.isArray(snap.messages) ? snap.messages : [],
      head: Number(snap.head ?? snap.messages?.at(-1)?.seq ?? 0),
      graph: snap.graph || { nodes: [], edges: [] },
      events: Array.isArray(snap.events) ? snap.events : [],
      providerTotals:
        snap.providerTotals || computeProviderTotalsClient(snap.state),
      idle: snap.idle !== undefined ? Boolean(snap.idle) : true,
      queue_length: Number(snap.queue_length) || 0,
      bakeoff_report: snap.bakeoff_report ?? null,
      blind_aliases: snap.blind_aliases ?? null,
    };
    app.rawStale = true;
    if (snap.state?.phase !== "sealed") {
      app.pendingReveal = false;
    }

    if (sameSwarm && app.snapshot.head > prevHead && !app.followLatest) {
      app.unseenCount += app.snapshot.head - prevHead;
    }

    if (snap.state?.bakeoff) {
      const blind = isBlindModeActive(snap.state);
      if (
        app.bakeoffReportSwarmId !== snap.state.id ||
        app.bakeoffReportAnonymized !== blind
      ) {
        void fetchBakeoffReport(snap.state.id, blind, false);
      }
    } else {
      app.bakeoffReport = null;
      app.bakeoffReportSwarmId = null;
      app.bakeoffReportAnonymized = null;
    }

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderAll();
    updateGraphView();
  }

  function handleSseMessage(payload) {
    if (!app.snapshot) return;
    const msg = payload.message;
    if (msg && typeof msg.seq === "number") {
      const exists = app.snapshot.messages.some((m) => m.seq === msg.seq);
      if (!exists) {
        app.snapshot.messages.push(msg);
        app.snapshot.head = Math.max(app.snapshot.head, msg.seq);
        if (!app.followLatest && app.activeTab === "board") {
          app.unseenCount += 1;
        }
      }
      app.snapshot.events.push({
        ts: msg.time || new Date().toISOString(),
        type: "message",
        member: msg.agent,
        summary: `${msg.agent} posted #${msg.seq}`,
        detail: String(msg.text || "").slice(0, 180),
      });
      if (app.snapshot.events.length > 200) {
        app.snapshot.events = app.snapshot.events.slice(-200);
      }
    }
    if (payload.state) app.snapshot.state = payload.state;
    if (payload.graph) app.snapshot.graph = payload.graph;
    if (payload.idle !== undefined) app.snapshot.idle = Boolean(payload.idle);
    if (payload.queue_length !== undefined) {
      app.snapshot.queue_length = Number(payload.queue_length) || 0;
    }
    if (payload.bakeoff_report !== undefined) {
      app.snapshot.bakeoff_report = payload.bakeoff_report;
    }
    app.snapshot.providerTotals =
      payload.providerTotals || computeProviderTotalsClient(app.snapshot.state);
    app.rawStale = true;

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderChrome();
    renderTabBadges();
    renderOverview();
    renderBoard(true);
    renderMembers();
    renderTelemetry();
    updateGraphView();
  }

  function handleSseMember(payload) {
    if (!app.snapshot) return;
    if (payload.state) {
      app.snapshot.state = payload.state;
    } else if (payload.member?.name && app.snapshot.state?.members) {
      app.snapshot.state.members[payload.member.name] = payload.member;
    }
    if (payload.idle !== undefined) app.snapshot.idle = Boolean(payload.idle);
    if (payload.queue_length !== undefined) {
      app.snapshot.queue_length = Number(payload.queue_length) || 0;
    }
    app.snapshot.providerTotals =
      payload.providerTotals || computeProviderTotalsClient(app.snapshot.state);

    // Sync graph node metadata without losing edges
    if (app.snapshot.graph && app.snapshot.state?.members) {
      app.snapshot.graph = {
        nodes: Object.entries(app.snapshot.state.members).map(([id, m]) => ({
          ...m,
          id,
          name: id,
        })),
        edges: app.snapshot.graph.edges || [],
      };
    }
    app.rawStale = true;

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderChrome();
    renderTabBadges();
    renderOverview();
    renderBoard();
    renderMembers();
    renderTelemetry();
    updateGraphView();
  }

  function handleSseActivity(payload) {
    if (!app.snapshot?.state?.members) return;
    const memberName = payload.member;
    const member = app.snapshot.state.members[memberName];
    if (!member) return;

    const prevStatus = member.status;
    member.activity = payload.activity ?? payload.entry?.summary ?? "";
    if (Array.isArray(payload.activity_log)) {
      member.activity_log = payload.activity_log;
    } else if (payload.entry) {
      member.activity_log = [...(member.activity_log || []), payload.entry].slice(-20);
    }

    if (payload.entry) {
      app.snapshot.events.push({
        ts: payload.entry.ts || new Date().toISOString(),
        type: "activity",
        member: memberName,
        summary: payload.entry.summary || "",
        detail: payload.entry.kind || "",
      });
      if (app.snapshot.events.length > 200) {
        app.snapshot.events = app.snapshot.events.slice(-200);
      }
    }
    app.rawStale = true;
    renderTabBadges();

    // Surgical DOM patch so rapid streaming activity never disrupts dropdowns/focus
    let patchedOverview = false;
    const ovEl = dom.overviewWorkers?.querySelector(
      `[data-overview-activity="${CSS.escape(memberName)}"]`,
    );
    if (ovEl && prevStatus === "working" && member.activity) {
      ovEl.textContent = member.activity;
      patchedOverview = true;
    }
    if (!patchedOverview) {
      renderOverview();
    }

    let patchedMember = false;
    const mActEls = dom.membersGrid.querySelectorAll(
      `[data-member-activity="${CSS.escape(memberName)}"]`,
    );
    if (mActEls.length && prevStatus === "working" && member.activity) {
      for (const element of mActEls) element.textContent = member.activity;
      patchedMember = true;
      const logCountEl = dom.membersGrid?.querySelector(
        `[data-member-log-count="${CSS.escape(memberName)}"]`,
      );
      if (logCountEl) {
        logCountEl.textContent = `Recent activity (${(member.activity_log || []).length})`;
      }
      const logListEl = dom.membersGrid?.querySelector(
        `[data-member-log="${CSS.escape(memberName)}"]`,
      );
      if (logListEl && !logListEl.hidden) {
        logListEl.innerHTML = renderActivityLogItems(member.activity_log || []);
      }
    }
    if (!patchedMember) {
      renderMembers();
    }
  }

  function handleSseStatus(payload) {
    if (!app.snapshot) return;
    if (payload.state) {
      app.snapshot.state = payload.state;
    } else if (payload.status && app.snapshot.state) {
      app.snapshot.state.status = payload.status;
    }
    if (payload.idle !== undefined) app.snapshot.idle = Boolean(payload.idle);
    if (payload.queue_length !== undefined) {
      app.snapshot.queue_length = Number(payload.queue_length) || 0;
    }
    if (payload.bakeoff_report !== undefined) {
      app.snapshot.bakeoff_report = payload.bakeoff_report;
    }
    if (app.snapshot.state?.phase !== "sealed") {
      app.pendingReveal = false;
    }
    if (payload.reason === "max_rounds_reached") {
      showToast("Swarm paused auto-wake: max_rounds reached. Post a follow-up or click +12 Rounds to continue.", "warn", 6500);
    }
    app.snapshot.providerTotals = computeProviderTotalsClient(app.snapshot.state);
    app.rawStale = true;

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderChrome();
    renderProviderAlertBanner();
    renderTabBadges();
    renderOverview();
    renderBoard(false);
    renderMembers();
    updateGraphView();
  }

  function handleSseAlert(payload) {
    if (!app.snapshot) return;
    if (payload.state) {
      app.snapshot.state = payload.state;
    }
    if (payload.alert && !payload.alert.acknowledged) {
      showToast(payload.alert.message || "Provider alert triggered.", "error", 9000);
    }
    renderProviderAlertBanner();
    renderTabBadges();
    renderOverview();
    renderMembers();
  }

  function syncSwarmSummaryFromState(state, head) {
    if (!state?.id) return;
    const existing = app.swarms.find((s) => s.id === state.id);
    const activeAlerts = Array.isArray(state.alerts)
      ? state.alerts.filter((a) => !a.acknowledged).length
      : existing?.alert_count ?? 0;
    const summary = {
      id: state.id,
      title: state.title,
      status: state.status,
      pattern: state.pattern,
      phase: state.phase ?? null,
      bakeoff: Boolean(state.bakeoff),
      idle: app.snapshot?.idle ?? existing?.idle ?? true,
      cwd: state.cwd,
      member_count: Object.keys(state.members || {}).length,
      post_count: head ?? existing?.post_count ?? 0,
      alert_count: activeAlerts,
      created_at: state.created_at,
      updated_at: state.updated_at,
    };
    if (existing) {
      Object.assign(existing, summary);
    } else {
      app.swarms.unshift(summary);
    }
    renderSwarmSelect();
  }

  // --------------------------------------------------------------------------
  // Top Chrome & Usage Strip Rendering
  // --------------------------------------------------------------------------
  function renderSwarmPicker() {
    const query = dom.swarmSearch.value.trim().toLowerCase();
    const filter = dom.swarmStatusFilter.value;
    const state = app.snapshot?.state;
    const blindMap = isBlindModeActive(state) ? buildBlindIdentityMap(state) : null;
    const choices = app.swarms.filter((swarm) => {
      const matchesStatus = filter === "all" ||
        (filter === "bakeoff" ? swarm.bakeoff : filter === "idle" ? (swarm.idle ?? swarm.status === "idle") : swarm.status === "running" && !swarm.idle);
      const title = maskTextForBlind(swarm.title || swarm.id, blindMap);
      return matchesStatus && (!query || `${title} ${swarm.id}`.toLowerCase().includes(query));
    });
    const html = choices.map((swarm) => {
      const current = swarm.id === app.activeSwarmId;
      const title = maskTextForBlind(swarm.title || swarm.id, blindMap);
      const status = swarm.idle && swarm.status === "running" ? "Idle" : swarmStatus(swarm);
      return `<button type="button" data-swarm-id="${escapeHtml(swarm.id)}"${current ? ' aria-current="true"' : ""}>
        <span>${escapeHtml(title)}</span>
        <span class="picker-status">${swarm.bakeoff ? "Bake-Off · " : ""}${escapeHtml(status)}</span>
      </button>`;
    }).join("") || '<p class="hint-text">No matching swarms.</p>';
    if (dom.swarmPickerList.innerHTML !== html) {
      const focusedId = document.activeElement?.dataset?.swarmId;
      dom.swarmPickerList.innerHTML = html;
      if (focusedId) dom.swarmPickerList.querySelector(`[data-swarm-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
    }
  }

  function renderSwarmSelect() {
    const state = app.snapshot?.state;
    const blindMap = isBlindModeActive(state) ? buildBlindIdentityMap(state) : null;
    const selected = app.swarms.find(({ id }) => id === app.activeSwarmId);
    dom.swarmTitleText.textContent = maskTextForBlind(selected?.title || state?.title || "Choose a swarm", blindMap);
    const options = app.swarms.map(({ id, title }) => [id, maskTextForBlind(title || id, blindMap)]);
    const sig = JSON.stringify(options);
    if (sig !== app.lastSwarmSelectSig) {
      app.lastSwarmSelectSig = sig;
      dom.swarmSelect.innerHTML = options.map(([id, title]) => `<option value="${escapeHtml(id)}">${escapeHtml(title)}</option>`).join("");
    }
    dom.swarmSelect.value = app.activeSwarmId || "";
    dom.swarmSelect.disabled = !app.swarms.length;
    if (dom.swarmSwitcher.open) renderSwarmPicker();
  }

  function swarmStatus(state) {
    if (state.paused) return "Paused";
    const status = state.status || "idle";
    return status[0].toUpperCase() + status.slice(1);
  }

  function renderProviderAlertBanner() {
    const state = app.snapshot?.state;
    const blind = isBlindModeActive(state);
    const activeAlert = (state?.alerts || []).find((alert) => !alert.acknowledged);
    const globalAlert = blind ? null : app.globalAlerts.find((alert) => !alert.acknowledged);
    const alert = activeAlert || globalAlert;
    const alertSwarm = activeAlert ? state.id : globalAlert?.swarm_id;
    let label = "";
    let detail = "";
    let action = "";
    if (state?.paused || state?.status === "paused") label = "Paused";
    if (["reconnecting", "polling"].includes(app.sseState)) label = "Reconnecting";
    if (app.sseState === "error") label = "Offline";
    if (alert) {
      label = alert.auto_failed_over ? "Failover" : "Error";
      detail = blind ? "" : alert.message || "";
      action = alertSwarm
        ? `<button type="button" class="btn btn-ghost btn-sm" data-ack-alert="${escapeHtml(alert.id)}" data-ack-swarm="${escapeHtml(alertSwarm)}">Dismiss</button>`
        : "";
      if (alert.fix_command && advancedDetails(state)) {
        action = `<button type="button" class="btn btn-ghost btn-sm" data-copy-cmd="${escapeHtml(alert.fix_command)}">Copy fix</button>` + action;
      }
    }
    dom.providerAlertBanner.hidden = !label;
    const html = label ? `<div class="provider-alert-item"><strong>${label}</strong>
      ${detail ? `<span class="provider-alert-detail">${escapeHtml(detail)}</span>` : ""}${action}</div>` : "";
    if (dom.providerAlertBanner.innerHTML !== html) dom.providerAlertBanner.innerHTML = html;
  }

  function updateTabVisibility() {
    $("tab-raw").hidden = !advancedDetails() && !(app.inspectOnce && app.activeTab === "raw");
  }

  function renderChrome() {
    const state = app.snapshot?.state;
    const hasSwarm = Boolean(state);
    const blind = isBlindModeActive(state);
    document.documentElement.dataset.blind = String(blind);
    dom.emptyState.hidden = hasSwarm;
    updateTabVisibility();
    for (const btn of dom.tabButtons) {
      const selected = btn.dataset.tab === app.activeTab && !btn.hidden;
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      dom.panels[btn.dataset.tab].hidden = !hasSwarm || !selected;
    }
    dom.titleEditor.hidden = !hasSwarm || blind;
    dom.blindNotice.hidden = !blind;

    for (const button of [dom.btnPauseResume, dom.btnMobilePause]) {
      button.hidden = !hasSwarm || !(state.paused || state.status === "paused" || (state.status === "running" && !app.snapshot.idle));
      const paused = hasSwarm && (state.paused || state.status === "paused");
      button.dataset.action = paused ? "resume" : "pause";
      button.textContent = paused ? "Resume" : "Pause";
    }
    for (const id of ["btn-inspector", "btn-copy-debug", "btn-download-logs"]) {
      $(id).disabled = !hasSwarm || blind;
    }
    dom.btnProviders.disabled = blind;
    $("raw-details").hidden = blind;
    $("raw-blind-placeholder").hidden = !blind;
  }

  function setAdvancedMode(enabled, persist = true) {
    app.advanced = enabled;
    document.documentElement.dataset.density = enabled ? "advanced" : "essential";
    for (const button of [dom.btnDensity, dom.btnDensityMenu]) button.setAttribute("aria-pressed", String(enabled));
    if (persist) {
      try { localStorage.setItem(DENSITY_STORAGE_KEY, String(enabled)); } catch { /* Storage may be disabled. */ }
    }
    if (!enabled && app.activeTab === "raw" && !app.inspectOnce) {
      switchTab(app.snapshot?.state?.bakeoff ? "overview" : "board", document.activeElement === $("tab-raw"));
    }
    renderAll();
    updateGraphView();
    if (app.providersDrawerOpen) renderProvidersDrawer();
  }

  function renderTabBadges() {
    const state = app.snapshot?.state;
    const errors = Object.values(state?.members || {}).filter((member) => !member.killed && member.status === "error").length;
    dom.overviewBadge.hidden = errors === 0;
    dom.overviewBadge.textContent = errors ? String(errors) : "";
    dom.overviewBadge.setAttribute("aria-label", `${errors} members need attention`);
    dom.overviewBadge.classList.toggle("badge-alert", errors > 0);
    if (dom.boardBadge) {
      const msgCount = state
        ? Math.max(app.snapshot?.messages?.length || 0, Number(state.post_count) || 0)
        : 0;
      dom.boardBadge.hidden = !state || msgCount === 0;
      dom.boardBadge.textContent = msgCount ? String(msgCount) : "";
      dom.boardBadge.setAttribute("aria-label", `${msgCount} ${msgCount === 1 ? "message" : "messages"}`);
      dom.boardBadge.title = `${msgCount} ${msgCount === 1 ? "message" : "messages"}`;
    }
  }

  function renderEmptyProviders() {
    if (!dom.emptyProviders) return;
    const providers = app.meta.providers || {};
    const keys = Object.keys(providers).length
      ? Object.keys(providers).sort(
          (a, b) => providerMeta(a).order - providerMeta(b).order || a.localeCompare(b),
        )
      : ["agy", "gemini", "codex", "claude", "grok", "opencode", "mock"];
    dom.emptyProviders.innerHTML = keys
      .map((k) => {
        const info = providerMeta(k);
        const ok = Boolean(providers[k]?.available);
        return `<span class="pill pill-provider" data-provider="${escapeHtml(k)}"${providerStyleAttr(k)} title="${escapeHtml(providers[k]?.bin || providers[k]?.base_url || (ok ? "Available" : "Not detected"))}">
          <span class="provider-dot" data-provider="${escapeHtml(k)}"${providerStyleAttr(k)}></span>
          <span>${escapeHtml(info.label)}</span>
          <span>${ok ? "✓" : "—"}</span>
        </span>`;
      })
      .join("");
  }

  // --------------------------------------------------------------------------
  // Sealed / Blind / Bake-Off / Stall Actions
  // --------------------------------------------------------------------------
  function toggleBlindMode() {
    const state = app.snapshot?.state;
    if (!isBlindCapable(state)) return;
    rememberDraft();
    const next = !isBlindModeActive(state);
    app.blindModeBySwarm.set(state.id, next);
    app.bakeoffRequest = null;
    app.bakeoffLoading = false;
    app.bakeoffExpandedDiffs.clear();
    if (next) {
      app.rawData = null;
      app.rawSwarmId = null;
      app.rawRequest = null;
      app.rawLoading = false;
      dom.rawCodeView.textContent = "";
      dom.rawMetaInfo.textContent = "";
      app.pendingRemoval = null;
      clearBoardFilters();
      dom.swarmSearch.value = "";
      dom.swarmTitleInput.value = "";
      void commitTitleEdit(false);
      dom.swarmSwitcher.open = false;
      dom.swarmPickerList.replaceChildren();
      dom.addMemberDrawer.reset();
      dom.gcResults.replaceChildren();
      app.gcLastResult = null;
      dom.toastRegion.replaceChildren();
      if (app.activeTab === "raw") app.inspectOnce = true;
    }
    app.pendingApplyKey = null;
    renderAll();
    showDraft();
    updateGraphView();
    if (state.bakeoff) {
      void fetchBakeoffReport(state.id, next, false);
    }
  }

  async function revealActiveSwarm() {
    if (!app.activeSwarmId || app.revealingSwarm) return;
    const targetId = app.activeSwarmId;
    app.revealingSwarm = true;
    renderOverview();
    try {
      await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}/reveal`, {
        method: "POST",
        body: { caller: "coordinator" },
      });
      app.pendingReveal = false;
      showToast("Swarm revealed — hidden peer posts unsealed and queued wakeups drained.", "ok");
      const snap = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}`);
      if (app.activeSwarmId === targetId && snap) {
        applyFullSnapshot(snap);
      }
      await refreshSwarmList();
    } catch (err) {
      showToast(`Failed to reveal swarm: ${err.message}`, "error");
    } finally {
      app.revealingSwarm = false;
      renderOverview();
      renderBoard(false);
    }
  }

  async function retryStalledQueue() {
    if (!app.activeSwarmId) return;
    const targetId = app.activeSwarmId;
    const state = app.snapshot?.state;
    try {
      const errored = Object.values(state?.members || {}).filter(
        (m) => m && m.name !== "coordinator" && !m.killed && (m.status === "error" || m.last_error),
      );
      for (const m of errored) {
        await apiFetch(
          `./api/swarms/${encodeURIComponent(targetId)}/members/${encodeURIComponent(m.name)}`,
          { method: "PATCH", body: { action: "retry" } },
        ).catch(() => {});
      }
      await apiFetch(
        `./api/swarms/${encodeURIComponent(targetId)}/control`,
        { method: "POST", body: { action: "resume" } },
      );
      showToast("Retried stalled queue.", "ok");
      const snap = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}`);
      if (app.activeSwarmId === targetId && snap) {
        applyFullSnapshot(snap);
      }
    } catch (err) {
      showToast(`Retry failed: ${err.message}`, "error");
    }
  }

  function bakeoffViewIsCurrent(swarmId, anonymized) {
    return app.activeSwarmId === swarmId && app.snapshot?.state?.id === swarmId &&
      isBlindModeActive(app.snapshot.state) === anonymized;
  }

  function currentBakeoffReport(state) {
    const blind = isBlindModeActive(state);
    const matches = (report) => report?.swarm_id === state.id && report.anonymized === blind;
    if (matches(app.bakeoffReport)) return app.bakeoffReport;
    return matches(app.snapshot?.bakeoff_report) ? app.snapshot.bakeoff_report : null;
  }

  async function fetchBakeoffReport(swarmId, anonymized = true, showErrorToast = false) {
    if (!bakeoffViewIsCurrent(swarmId, anonymized)) return;
    const request = { swarmId, anonymized };
    app.bakeoffRequest = request;
    app.bakeoffLoading = true;
    renderBakeoffPanel();
    try {
      const { report } = await apiFetch(
        `./api/swarms/${encodeURIComponent(swarmId)}/bakeoff?anonymize=${anonymized}&board=true`,
      );
      if (app.bakeoffRequest !== request || !bakeoffViewIsCurrent(swarmId, anonymized) ||
          report?.swarm_id !== swarmId || report.anonymized !== anonymized) return;
      if (app.pendingApplyKey?.checkout !== report.checkout) app.pendingApplyKey = null;
      app.bakeoffReport = report;
      app.bakeoffReportSwarmId = swarmId;
      app.bakeoffReportAnonymized = anonymized;
    } catch (err) {
      if (showErrorToast && app.bakeoffRequest === request && bakeoffViewIsCurrent(swarmId, anonymized)) {
        showToast(`Failed to load Bake-Off report: ${err.message}`, "error");
      }
    } finally {
      if (app.bakeoffRequest === request) {
        app.bakeoffRequest = null;
        app.bakeoffLoading = false;
        renderBakeoffPanel();
      }
    }
  }

  async function handleEvaluateBakeoff() {
    if (!app.activeSwarmId || app.bakeoffEvaluating) return;
    const targetId = app.activeSwarmId;
    app.pendingApplyKey = null;
    app.bakeoffEvaluating = true;
    renderBakeoffPanel();
    try {
      await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}/bakeoff/evaluate`, { method: "POST", body: {} });
      if (app.activeSwarmId !== targetId) return;
      showToast("Bake-Off evaluation complete.", "ok");
      await fetchBakeoffReport(targetId, isBlindModeActive(), true);
      const snap = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}`);
      if (app.activeSwarmId === targetId && snap) applyFullSnapshot(snap);
    } catch (err) {
      if (app.activeSwarmId === targetId) showToast(`Bake-Off evaluation failed: ${err.message}`, "error");
    } finally {
      app.bakeoffEvaluating = false;
      renderBakeoffPanel();
    }
  }

  function canApplyCandidate(report, candidate) {
    return Boolean(report?.checkout && !report.applied && report.tripwire_clean &&
      candidate?.check_result?.verdict === "pass" && candidate.patch_verified && candidate.patch &&
      candidate.blind_token && app.snapshot?.idle && !app.bakeoffEvaluating);
  }

  async function handleApplyBakeoffCandidate(candKey, confirmed) {
    const state = app.snapshot?.state;
    if (!state?.bakeoff || app.applyingBakeoffs.has(state.id)) return;
    const report = currentBakeoffReport(state);
    const candidate = report?.candidates.find((entry) => entry.blind_token === candKey);
    if (!canApplyCandidate(report, candidate)) return;
    if (!confirmed) {
      app.pendingApplyKey = { candidate: candKey, checkout: report.checkout };
      renderBakeoffPanel();
      dom.overviewBakeoff.querySelector("[data-cancel-apply]")?.focus();
      return;
    }
    if (app.pendingApplyKey?.candidate !== candKey || app.pendingApplyKey.checkout !== report.checkout) return;
    const targetId = state.id;
    const blind = isBlindModeActive(state);
    const selector = blind || !candidate.attempt_id ? { blind_token: candKey } : { attempt_id: candidate.attempt_id };
    app.applyingBakeoffs.add(targetId);
    renderBakeoffPanel();
    try {
      const { report: applied } = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}/bakeoff/apply`, {
        method: "POST", body: { ...selector, expected_checkout: report.checkout },
      });
      if (app.snapshot?.state?.id !== targetId) return;
      if (bakeoffViewIsCurrent(targetId, blind) && applied?.swarm_id === targetId && applied.anonymized === blind) {
        // Invalidate pre-apply reads so a late response cannot resurrect the Apply button.
        app.bakeoffRequest = null;
        app.bakeoffLoading = false;
        app.bakeoffReport = { ...applied, checkout: report.checkout };
      }
      showToast("Patch applied to the current checkout.", "ok");
    } catch (err) {
      if (app.snapshot?.state?.id === targetId) showToast(`Apply patch failed: ${err.message}`, "error");
    } finally {
      app.applyingBakeoffs.delete(targetId);
      if (app.snapshot?.state?.id === targetId) {
        app.pendingApplyKey = null;
        renderBakeoffPanel();
        await fetchBakeoffReport(targetId, isBlindModeActive());
      }
    }
  }

  function renderBakeoffPanel() {
    const state = app.snapshot?.state;
    if (!state?.bakeoff) {
      setHtml(dom.overviewBakeoff, "");
      return;
    }
    const blind = isBlindModeActive(state);
    const blindMap = blind ? buildBlindIdentityMap(state) : null;
    const report = currentBakeoffReport(state);
    const candidates = report?.candidates ?? [];
    const applied = Boolean(report?.applied);
    const applying = app.applyingBakeoffs.has(state.id);
    const advanced = advancedDetails(state);
    const multiple = candidates.filter((candidate) => canApplyCandidate(report, candidate)).length > 1;
    const baseSha = report?.base_sha || state.base_sha || "";
    const checkout = report?.checkout === "HEAD" ? "Detached HEAD" : report?.checkout;
    const rows = candidates.map((candidate) => {
      const key = candidate.blind_token;
      const check = candidate.check_result;
      const { label, className } = getCandidatePresentation(check?.verdict);
      const rejected = check?.verdict === "rejected_test_tamper";
      const name = blind ? candidate.candidate : candidate.member || candidate.candidate;
      const diffOpen = app.bakeoffExpandedDiffs.has(key);
      const canApply = canApplyCandidate(report, candidate);
      const confirm = canApply && app.pendingApplyKey?.candidate === key;
      const evidence = advanced ? Object.entries(check?.evidence || {}).map(([kind, result]) =>
        `<div>${escapeHtml(kind)} · ${escapeHtml(getCandidatePresentation(result?.verdict).label)}</div>`).join("") : "";
      const lineage = candidate.lineage;
      return `<article class="bakeoff-candidate-card">
        <div class="bakeoff-candidate-head">
          <div class="bakeoff-candidate-id">
            <strong class="bakeoff-candidate-name">${escapeHtml(name)}</strong>
            <span class="pill ${className}">${label}</span>
          </div>
          <div class="bakeoff-candidate-actions">
            ${candidate.patch ? `<button type="button" class="btn btn-ghost btn-sm" aria-expanded="${diffOpen}" data-toggle-diff="${escapeHtml(key)}">${diffOpen ? "Hide changes" : "View changes"}</button>` : ""}
            ${canApply && !confirm ? `<button type="button" class="btn btn-secondary btn-sm" data-apply-candidate="${escapeHtml(key)}"${applying ? " disabled" : ""}>${multiple ? "Apply this patch" : "Apply…"}</button>` : ""}
          </div>
        </div>
        ${rejected ? '<p class="candidate-note">Edited frozen tests or protected config files. This patch cannot win.</p>' : ""}
        ${advanced && check ? `<details class="candidate-evidence" data-preserve-key="evidence-${escapeHtml(key)}">
          <summary>Evidence</summary>
          ${evidence}
          ${!rejected && candidate.patch_verified && candidate.patch ? "<div>Archived patch hash matched.</div>" : ""}
          ${lineage ? `<div>${escapeHtml([lineage.provider, lineage.model, lineage.effort].filter(Boolean).join(" · "))}${candidate.mixed_model ? " · Model changed during attempt" : ""}</div>` : ""}
          ${check.wall_ms ? `<div>${escapeHtml(formatDuration(check.wall_ms))}</div>` : ""}
          ${candidate.diff_stat ? `<pre class="bakeoff-diff-stat">${escapeHtml(candidate.diff_stat)}</pre>` : ""}
          ${check.error ? `<p>${escapeHtml(check.error)}</p>` : ""}
        </details>` : ""}
        ${diffOpen && candidate.patch
          ? `<pre class="bakeoff-diff-view" tabindex="0" aria-label="Changes from ${escapeHtml(name)}"><code>${formatDiffHtml(maskTextForBlind(candidate.patch, blindMap))}</code></pre>` : ""}
        ${confirm ? `<div class="apply-confirm-bar" role="group" aria-label="Confirm patch application">
          <div><strong>${escapeHtml(candidate.candidate)}</strong> to <strong>${escapeHtml(maskTextForBlind(checkout, blindMap))}</strong>
            <div>Pinned base <code>${escapeHtml(baseSha)}</code></div>
            <div>This changes your working tree.</div>
          </div>
          <div class="apply-confirm-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-cancel-apply${applying ? " disabled" : ""}>Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" data-confirm-apply="${escapeHtml(key)}"${applying ? " disabled" : ""}>${applying ? "Applying…" : "Apply patch"}</button>
          </div>
        </div>` : ""}
      </article>`;
    }).join("");

    setHtml(dom.overviewBakeoff, `<section class="bakeoff-card">
      <div class="bakeoff-header">
        <h2 class="section-heading">Worktree Bake-Off</h2>
        <div class="bakeoff-header-actions">
          <button type="button" class="btn btn-toggle btn-sm" data-toggle-blind aria-pressed="${blind}">Blind view</button>
          <button type="button" class="btn btn-ghost btn-sm" data-refresh-bakeoff${app.bakeoffLoading || applying ? " disabled" : ""}>Refresh</button>
          ${advanced ? '<button type="button" class="btn btn-ghost btn-sm" data-open-gc>Cleanup Worktrees</button>' : ""}
          <button type="button" class="btn btn-secondary btn-sm" data-evaluate-bakeoff${app.bakeoffEvaluating || applying || applied || !app.snapshot.idle ? " disabled" : ""}>${app.bakeoffEvaluating ? "Evaluating…" : "Evaluate"}</button>
        </div>
      </div>
      ${applied ? '<p class="candidate-note" role="status">Patch applied to the current checkout.</p>' : ""}
      ${report?.warning ? `<p class="candidate-note">${escapeHtml(report.warning)}</p>` : ""}
      ${!applied && candidates.some(({ check_result }) => check_result?.tripwire_clean === false) ? '<p class="candidate-note">The checkout changed during evaluation. Applying is unavailable.</p>' : ""}
      ${rows || `<p class="hint-text">${app.bakeoffLoading ? "Loading Bake-Off report…" : "Candidate evidence is currently unavailable."}</p>`}
    </section>`);
  }

  function renderSealedComposerHints(state) {
    dom.boardSealedHint.hidden = state.phase !== "sealed";
    dom.boardSealedHint.textContent = state.phase === "sealed" ? "Reveal peers before follow-up posts can wake workers." : "";
  }

  function workerStatus(member) {
    if (member.killed) return ["Removed", "killed"];
    const status = member.status || "waiting";
    return [status === "error" ? "Needs attention" : status[0].toUpperCase() + status.slice(1), status];
  }

  function workerStatusPill(member) {
    const [label, status] = workerStatus(member);
    return `<span class="pill pill-status-${escapeHtml(status)}">${escapeHtml(label)}</span>`;
  }

  function memberIdentity(member, label, blind) {
    return `<span class="member-identity">${providerDot(member.provider, blind, label)}<strong class="member-name">${escapeHtml(label)}</strong></span>`;
  }

  function memberActivity(member, dataAttribute) {
    if (member.status !== "working") return "";
    return `<span class="team-activity" ${dataAttribute}="${escapeHtml(member.name)}">${escapeHtml(member.activity || "Working…")}</span>`;
  }

  function renderOverview() {
    const snap = app.snapshot;
    if (!snap?.state) {
      setHtml(dom.overviewBakeoff, "");
      setHtml(dom.overviewLatest, "");
      return;
    }
    const state = snap.state;
    const blind = isBlindModeActive(state);
    const blindMap = blind ? buildBlindIdentityMap(state) : null;
    const clean = (value) => escapeHtml(maskTextForBlind(value, blindMap));
    const workers = Object.values(state.members || {}).filter((member) => member.name !== "coordinator" && !member.killed);
    if (blind) workers.sort((a, b) => displayMemberName(a.name, state, blindMap).localeCompare(displayMemberName(b.name, state, blindMap), undefined, { numeric: true }));
    const turns = countWorkerTurns(state);
    const rounds = Math.max(1, Number(state.max_rounds) || 12);
    const status = swarmStatus(state);
    const advanced = advancedDetails(state);
    setHtml(dom.overviewHero, `<section class="overview-goal">
      <div class="hero-top">
        <div class="hero-pills">
          <span class="pill pill-status-${escapeHtml(state.status || "idle")}">${escapeHtml(status)}</span>
          ${state.phase === "sealed" ? '<span class="hint-text">Sealed</span>' : ""}
        </div>
        <div class="hero-pills">
          ${isBlindCapable(state) && !state.bakeoff ? `<button type="button" class="btn btn-toggle btn-sm" data-toggle-blind aria-pressed="${blind}">Blind view</button>` : ""}
          ${state.phase === "sealed" ? `<button type="button" class="btn btn-secondary btn-sm" data-request-reveal${app.revealingSwarm ? " disabled" : ""}>Reveal peers</button>` : ""}
        </div>
      </div>
      <h1 class="hero-goal-title">${clean(state.goal?.title || state.title || "Swarm goal")}</h1>
      ${state.goal?.line ? `<p class="hero-goal-line">${clean(state.goal.line)}</p>` : ""}
      ${app.pendingReveal && state.phase === "sealed" ? `<div class="apply-confirm-bar" role="group" aria-label="Confirm revealing peer posts">
        <span>Workers will be able to read peer posts and resume queued turns.</span>
        <div class="apply-confirm-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-cancel-reveal${app.revealingSwarm ? " disabled" : ""}>Cancel</button>
          <button type="button" class="btn btn-primary btn-sm" data-confirm-reveal${app.revealingSwarm ? " disabled" : ""}>Reveal peers</button>
        </div>
      </div>` : ""}
      ${advanced ? `<dl class="overview-settings"><div><dt>Workspace</dt><dd>${clean(state.cwd || "Server workspace")}</dd></div>
        <div><dt>Pattern</dt><dd>${clean(getPatternLabel(state.pattern))}</dd></div>
        <div><dt>Rounds</dt><dd>${turns} / ${rounds}</dd></div></dl>` : ""}
      <button type="button" class="btn btn-ghost btn-sm overview-reply" data-reply-in-board>Reply in Board <span aria-hidden="true">→</span></button>
    </section>`);

    const stalled = state.status === "running" && !state.paused && !snap.idle && !workers.some(({ status }) => status === "working");
    const blocked = snap.messages?.slice(-3).reverse().find((msg) => msg.tags?.some((tag) => tag === "blocked" || tag === "stall"));
    setHtml(dom.overviewAlerts, [
      turns >= rounds && rounds < 100 ? '<div class="overview-attention"><strong>Round limit reached</strong><button type="button" class="btn btn-secondary btn-sm" data-control-action="extend_rounds">Extend by 12</button></div>' : "",
      stalled ? '<div class="overview-attention"><strong>Queued turns need attention</strong><button type="button" class="btn btn-secondary btn-sm" data-retry-stall>Retry queue</button></div>' : "",
      blocked ? `<div class="overview-attention"><strong>${escapeHtml(displayMemberName(blocked.agent, state, blindMap))} needs attention</strong><button type="button" class="btn btn-ghost btn-sm" data-jump-seq="${Number(blocked.seq)}">View #${Number(blocked.seq)}</button></div>` : "",
    ].join(""));

    setHtml(dom.overviewWorkers, `<section class="team-section">
      <h2 class="section-heading">Active team</h2>
      ${workers.length ? workers.map((member) => `<div class="team-row">
        ${memberIdentity(member, displayMemberName(member.name, state, blindMap), blind)}
        <span class="team-detail"><span class="member-role">${escapeHtml(blind ? "Contestant" : member.role || "worker")}</span>
          ${blind ? "" : memberActivity(member, "data-overview-activity")}</span>
        ${workerStatusPill(member)}
      </div>`).join("") : '<p class="hint-text">No active workers.</p>'}
    </section>`);
    const latest = snap.messages.at(-1);
    const preview = latest && boardMessagePreview(latest.text, boardTextMask(blindMap, boardChannels()));
    setHtml(dom.overviewLatest, preview ? `<section class="latest-update">
      <div class="latest-update-header">
        <h2 class="section-heading">Latest update</h2>
        <button type="button" class="btn btn-ghost btn-sm" data-jump-seq="${Number(latest.seq)}">View #${Number(latest.seq)} in Board <span aria-hidden="true">→</span></button>
      </div>
      <p><strong>${escapeHtml(displayMemberName(latest.agent, state, blindMap))}</strong> · ${escapeHtml(preview)}</p>
    </section>` : "");
    renderBakeoffPanel();
  }

  function boardChannels() {
    const state = app.snapshot?.state;
    const aliases = isBlindModeActive(state) ? blindAliasesFor(state.id).channels : null;
    return getBoardChannels(state, app.snapshot?.messages, aliases);
  }

  function syncBoardFilterControls(state, blindMap, channels) {
    const blind = Boolean(blindMap);
    dom.boardBlindBtn.hidden = !isBlindCapable(state);
    dom.boardBlindBtn.setAttribute("aria-pressed", String(blind));
    dom.boardRevealBtn.hidden = state.phase !== "sealed";
    dom.boardRevealBtn.disabled = app.revealingSwarm;
    const options = channels.map(({ channel, label }) =>
      `<option value="${escapeHtml(label)}">#${escapeHtml(label)}</option>`).join("");
    setHtml(dom.boardChannelSelect, '<option value="">All channels</option>' + options);
    dom.boardChannelSelect.value = channels.find(({ channel }) => channel === app.boardChannel)?.label ?? "";
    setHtml(dom.boardTargetChannel, options);
    dom.boardTargetChannel.value = channels.find(({ channel }) => channel === app.sendChannel)?.label ?? "main";
    dom.boardSendTarget.hidden = channels.length === 1 && app.sendChannel === "main" &&
      (!app.boardChannel || app.boardChannel === "main");
    const rows = Object.values(state.members || {}).map((member) => ({
      member,
      display: displayMemberName(member.name, state, blindMap),
    }));
    if (blind) rows.sort((a, b) => a.display.localeCompare(b.display, undefined, { numeric: true }));
    setHtml(dom.boardMemberFilters, rows.map(({ member, display }) => {
      const active = app.boardMemberFilters.has(member.name);
      const selectable = !blind || blindMap.toReal.has(display) || !blindMap.toBlind.has(member.name);
      return `<button type="button" class="filter-chip" data-filter-member="${escapeHtml(display)}" aria-pressed="${active}"${selectable ? "" : " disabled"}>${escapeHtml(display)}</button>`;
    }).join(""));
    const count = Number(Boolean(app.boardChannel)) + app.boardMemberFilters.size;
    dom.boardFilterCount.hidden = count === 0;
    dom.boardFilterCount.textContent = String(count);
    dom.boardClearFilters.hidden = count === 0 && !app.boardSearch;
  }

  function boardTextMask(blindMap, channels) {
    if (!blindMap) return null;
    const labels = new Map(channels.map(({ channel, label }) => [channel.toLowerCase(), label]));
    return (text) => blindMap.mask(text, labels);
  }

  function boardMessagePreview(value, mask, limit = 240) {
    const preview = formatMessagePreview(value, mask);
    return preview.length > limit ? `${preview.slice(0, limit).trimEnd()}…` : preview;
  }

  function renderBoard() {
    const snap = app.snapshot;
    if (!snap?.state) return;

    const state = snap.state;
    const blind = isBlindModeActive(state);
    const blindMap = blind ? buildBlindIdentityMap(state) : null;
    const channels = boardChannels();
    const advanced = advancedDetails(state);
    const membersMap = state.members || {};
    const replies = snap.messages;
    const validSeqs = new Set(replies.map(({ seq }) => seq));
    const mentions = new Set(["all", ...Object.keys(membersMap)
      .map((name) => displayMemberName(name, state, blindMap).toLowerCase())]);
    const mask = boardTextMask(blindMap, channels);
    const clean = (value) => mask ? mask(String(value ?? "")) : String(value ?? "");

    renderSealedComposerHints(state);
    syncBoardFilterControls(state, blindMap, channels);
    const goal = clean(state.goal?.line || state.goal?.title || state.title);
    setHtml(dom.boardGoal, `<span class="board-goal-status">${escapeHtml(swarmStatus(state))}</span><span class="board-goal-text" title="${escapeHtml(goal)}">${escapeHtml(goal)}</span>`);

    const query = app.boardSearch.trim().toLowerCase();
    const visible = replies.filter((msg) => {
      if (app.boardChannel && (msg.channel || "main") !== app.boardChannel) return false;
      if (app.boardMemberFilters.size && !app.boardMemberFilters.has(msg.agent) &&
          !(msg.mentions || []).some((name) => app.boardMemberFilters.has(name))) return false;
      return !query || `${displayMemberName(msg.agent, state, blindMap)} #${msg.seq} ${clean(msg.text)} ${advanced ? (msg.tags || []).join(" ") : ""}`.toLowerCase().includes(query);
    });

    const memberSignature = Object.values(membersMap).map(({ name, provider, model, role, effort }) =>
      [name, provider, model, role, effort, displayMemberName(name, state, blindMap)]);
    const renderKey = JSON.stringify([state.id, blind, advanced, memberSignature,
      channels, visible.map(({ seq, text }) => [seq, text]), [...validSeqs], [...app.expandedSeqs]]);
    if (renderKey === app.boardRenderKey) {
      updateJumpLatestPill();
      return;
    }
    app.boardRenderKey = renderKey;
    const prevScrollTop = dom.boardFeed.scrollTop;
    if (!visible.length) {
      setHtml(dom.boardFeed, `<div class="board-empty">${replies.length
        ? "No posts match these filters." : "No posts yet. Mention a worker to start the conversation."}</div>`);
      updateJumpLatestPill();
      return;
    }

    const groups = [];
    for (const msg of visible) {
      const group = groups.at(-1);
      const prior = group?.items.at(-1);
      if (prior?.agent === msg.agent && prior.channel === msg.channel &&
          Math.abs(Date.parse(msg.time) - Date.parse(prior.time)) <= GROUP_WINDOW_MS) group.items.push(msg);
      else groups.push({ agent: msg.agent, channel: msg.channel || "main", items: [msg] });
    }

    const smallBoard = window.matchMedia("(max-width: 520px)").matches;
    const html = groups.map(({ agent, channel, items }) => {
      const member = membersMap[agent];
      const provider = member?.provider || (agent === "coordinator" || agent === "system" ? "human" : "mock");
      const label = displayMemberName(agent, state, blindMap);
      const model = advanced ? [member?.model, member?.effort, member?.role].filter(Boolean).join(" · ") : "";
      const channelLabel = channels.find((item) => item.channel === channel)?.label;
      return `<article class="msg-group">
        ${items.map((msg) => {
          const seq = Number(msg.seq);
          const bodyId = `msg-body-${seq}`;
          const raw = String(msg.text || "");
          const lines = raw.split(/\r?\n/);
          const limit = smallBoard ? 1250 : LONG_POST_CHARS;
          const isLong = raw.length > limit || lines.length > LONG_POST_LINES;
          const expanded = app.expandedSeqs.has(seq);
          const text = isLong && !expanded ? lines.slice(0, LONG_POST_LINES).join("\n").slice(0, limit) : raw;
          return `<div class="msg-item" id="msg-seq-${seq}" data-seq="${seq}" tabindex="-1">
            <header class="msg-group-header">
              <div class="msg-author-wrap">
                <strong class="msg-author">${escapeHtml(label)}</strong>
                ${providerDot(provider, blind, label)}
                <span class="msg-time" aria-hidden="true">·</span>
                <time class="msg-time" datetime="${escapeHtml(msg.time || "")}" title="${escapeHtml(formatShortTime(msg.time))}">${escapeHtml(formatRelativeTime(msg.time))}</time>
                ${channel !== "main" ? `<span class="msg-channel-pill">#${escapeHtml(channelLabel)}</span>` : ""}
                ${model ? `<span class="msg-author-meta">${escapeHtml(model)}</span>` : ""}
                ${advanced ? (msg.tags || []).map((tag) => `<span class="tag-badge">${escapeHtml(tag)}</span>`).join("") : ""}
              </div>
              <button type="button" class="seq-anchor" data-cite-seq="${seq}" aria-label="Cite post #${seq}">#${seq}</button>
            </header>
            <div class="msg-body" id="${bodyId}">${formatMessageBody(text, { mentions, validSeqs, mask })}</div>
            ${isLong ? `<button type="button" class="btn btn-ghost msg-expand-btn" aria-controls="${bodyId}" aria-expanded="${expanded}" data-toggle-expand="${seq}">${expanded
              ? "Show less" : `Show more (${lines.length} line${lines.length === 1 ? "" : "s"})`}</button>` : ""}
          </div>`;
        }).join("")}
      </article>`;
    }).join("");

    setHtml(dom.boardFeed, html);
    if (!dom.panels.board.hidden) {
      if (app.followLatest) scrollBoardToBottom();
      else dom.boardFeed.scrollTop = prevScrollTop;
    }
    updateJumpLatestPill();
  }

  function isFeedNearBottom() {
    return dom.boardFeed.scrollHeight - dom.boardFeed.scrollTop - dom.boardFeed.clientHeight <= 48;
  }

  function scrollBoardToBottom(smooth = false) {
    app.unseenCount = 0;
    dom.boardFeed.scrollTo({ top: dom.boardFeed.scrollHeight, behavior: smooth ? scrollBehavior() : "auto" });
    updateJumpLatestPill();
  }

  function updateJumpLatestPill() {
    dom.btnJumpLatest.hidden = app.activeTab !== "board" || (isFeedNearBottom() && !app.unseenCount);
    dom.jumpLatestLabel.textContent = app.unseenCount ? "New posts" : "Jump to latest";
    if (app.unseenCount) dom.btnJumpLatest.setAttribute("aria-label", `Jump to latest, ${app.unseenCount} new posts`);
    else dom.btnJumpLatest.removeAttribute("aria-label");
  }

  function clearBoardFilters() {
    app.boardSearch = "";
    app.boardChannel = "";
    app.boardMemberFilters.clear();
    dom.boardSearch.value = "";
  }

  function jumpToSeq(seq) {
    const seqNum = Number(seq);
    if (!Number.isSafeInteger(seqNum)) return;
    app.followLatest = false;
    if (app.activeTab !== "board") switchTab("board");
    let target = document.getElementById(`msg-seq-${seqNum}`);
    if (!target) {
      clearBoardFilters();
      renderBoard();
      target = document.getElementById(`msg-seq-${seqNum}`);
    }
    if (!target) {
      showToast(`Post #${seqNum} is outside the loaded Board history.`, "warn");
      return;
    }
    target.focus({ preventScroll: true });
    target.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    target.classList.remove("flash-highlight");
    void target.offsetWidth;
    target.classList.add("flash-highlight");
    updateJumpLatestPill();
  }

  function setCitationPreview(button) {
    const msg = app.snapshot?.messages.find(({ seq }) => seq === Number(button.dataset.jumpSeq));
    if (!msg) return;
    const state = app.snapshot.state;
    const blindMap = isBlindModeActive(state) ? buildBlindIdentityMap(state) : null;
    const text = boardMessagePreview(msg.text, boardTextMask(blindMap, boardChannels()), 130);
    button.title = `${displayMemberName(msg.agent, state, blindMap)} · ${text}`;
  }

  function draftKey(swarmId = app.activeSwarmId, channel = app.sendChannel) {
    return JSON.stringify([swarmId, channel]);
  }

  function draftForDisplay(value) {
    if (!isBlindModeActive()) return value;
    return boardTextMask(buildBlindIdentityMap(app.snapshot.state), boardChannels())(value);
  }

  function draftForSending(value) {
    if (!isBlindModeActive()) return value;
    const unmasked = buildBlindIdentityMap(app.snapshot?.state).unmaskMentions(value);
    const channels = new Map(boardChannels().map(({ channel, label }) => [label, channel]));
    return unmasked.replace(/@#(channel-\d+)\b/g, (mention, name) =>
      channels.has(name) ? `@#${channels.get(name)}` : mention);
  }

  function rememberDraft() {
    if (app.snapshot?.state?.id !== app.activeSwarmId || !app.activeSwarmId) return;
    const key = draftKey();
    const oldValue = app.drafts.get(key) || "";
    const value = dom.boardComposerInput.value;
    if (draftForDisplay(oldValue) === value) return;
    if (value) app.drafts.set(key, draftForSending(value));
    else app.drafts.delete(key);
  }

  function showDraft() {
    dom.boardComposerInput.value = draftForDisplay(app.drafts.get(draftKey()) || "");
    dom.boardComposerSend.disabled = !app.snapshot || app.sendingDrafts.has(draftKey());
    dom.mentionSuggestions.hidden = true;
  }

  function insertComposerText(text, start = dom.boardComposerInput.selectionStart) {
    const input = dom.boardComposerInput;
    const prefix = start && !/\s/.test(input.value[start - 1]) ? " " : "";
    input.setRangeText(`${prefix}${text}`, start, input.selectionEnd, "end");
    input.focus();
    rememberDraft();
  }

  function showMentionSuggestions() {
    const input = dom.boardComposerInput;
    const before = input.value.slice(0, input.selectionStart);
    const blind = isBlindModeActive();
    const typed = before.match(blind ? /(?:^|\s)@(Candidate [A-Za-z0-9]*|[A-Za-z0-9_-]*)$/i
      : /(?:^|\s)@([A-Za-z0-9_-]*)$/);
    const state = app.snapshot?.state;
    const blindMap = blind ? buildBlindIdentityMap(state) : null;
    const names = ["all", ...Object.values(state?.members || {}).filter((member) =>
      member.name !== "coordinator" && !member.killed && (!blind || blindMap.toReal.has(blindMap.toBlind.get(member.name))))
      .map(({ name }) => displayMemberName(name, state, blindMap)).sort()];
    const matches = typed ? names.filter((name) => name.toLowerCase().startsWith(typed[1].toLowerCase())).slice(0, 8) : [];
    dom.mentionSuggestions.hidden = matches.length === 0;
    if (matches.length) {
      const start = input.selectionStart - typed[1].length - 1;
      setHtml(dom.mentionSuggestions, matches.map((name) => `<button type="button" class="btn btn-ghost btn-sm" data-mention-value="${escapeHtml(name)}" data-mention-start="${start}">@${escapeHtml(name)}</button>`).join(""));
    }
  }

  function buildCatalogOptionsHtml(
    selectedProvider,
    selectedModel,
    selectedEffort,
    { bakeoffOnly = false } = {},
  ) {
    const catalog = (app.meta.catalog || []).filter((item) =>
      bakeoffOnly ? isBakeoffEligibleProvider(item.provider) : true,
    );
    const grouped = new Map();
    let matched = false;

    for (const item of catalog) {
      const prov = item.provider || "mock";
      if (!grouped.has(prov)) grouped.set(prov, []);
      grouped.get(prov).push(item);
    }

    const groupsHtml = [...grouped.entries()]
      .sort(([a], [b]) => providerMeta(a).order - providerMeta(b).order)
      .map(([prov, items]) => {
        const pInfo = providerMeta(prov);
        const avail = app.meta.providers?.[prov]?.available;
        const caps = getProviderCapabilities(prov);
        const capTag = caps.chat_only ? " · Chat-Only" : caps.bakeoff_eligible ? "" : " · Read";
        const groupLabel = `${pInfo.label}${capTag}${avail === false ? " (offline)" : ""}`;
        const opts = items
          .map((item) => {
            const val = JSON.stringify({
              provider: item.provider,
              model: item.model,
              effort: item.effort || "",
              tier: item.tier || "",
            });
            const isMatch =
              item.provider === selectedProvider &&
              item.model === selectedModel &&
              (item.effort || "") === (selectedEffort || "");
            if (isMatch) matched = true;
            const effText = item.effort ? ` · ${item.effort}` : "";
            return `<option value="${escapeHtml(val)}"${isMatch ? " selected" : ""}>${escapeHtml(item.label || item.model)} (${escapeHtml(item.model)}${escapeHtml(effText)})</option>`;
          })
          .join("");
        return `<optgroup label="${escapeHtml(groupLabel)}">${opts}</optgroup>`;
      });

    if (
      !matched &&
      selectedProvider &&
      selectedModel &&
      (!bakeoffOnly || isBakeoffEligibleProvider(selectedProvider))
    ) {
      const customVal = JSON.stringify({
        provider: selectedProvider,
        model: selectedModel,
        effort: selectedEffort || "",
      });
      groupsHtml.unshift(
        `<optgroup label="Current"><option value="${escapeHtml(customVal)}" selected>${escapeHtml(selectedProvider)} / ${escapeHtml(selectedModel)}${selectedEffort ? ` (${escapeHtml(selectedEffort)})` : ""}</option></optgroup>`,
      );
    }

    return groupsHtml.join("");
  }

  function renderActivityLogItems(log) {
    if (!Array.isArray(log) || log.length === 0) {
      return '<li class="hint-text" style="padding:4px 2px">No tool activity recorded yet.</li>';
    }
    return [...log]
      .reverse()
      .map(
        (entry) => `<li class="activity-entry">
          <span class="activity-ts">${escapeHtml(formatShortTime(entry.ts))}</span>
          <span class="activity-kind">${escapeHtml(entry.kind || "tool")}</span>
          <span class="activity-summary">${escapeHtml(entry.summary || "")}</span>
        </li>`,
      )
      .join("");
  }

  function renderMembers() {
    const state = app.snapshot?.state;
    if (!state) return;
    const blind = isBlindModeActive(state);
    const advanced = advancedDetails(state);
    if (dom.membersGrid.contains(document.activeElement) && document.activeElement.tagName === "SELECT" && !blind) return;
    const blindMap = blind ? buildBlindIdentityMap(state) : null;
    const all = Object.values(state.members || {});
    const removed = all.filter((member) => member.killed).length;
    dom.toggleShowKilled.closest("label").hidden = removed === 0;
    dom.killedCountLabel.textContent = "";
    dom.membersSummaryCount.textContent = "";
    dom.btnToggleGc.hidden = !advanced;
    dom.gcDrawer.hidden = !advanced || !app.gcDrawerOpen;
    dom.btnToggleAddMember.hidden = blind || Boolean(state.bakeoff);
    if (dom.btnToggleAddMember.hidden) {
      app.addDrawerOpen = false;
      dom.addMemberDrawer.hidden = true;
      dom.btnToggleAddMember.setAttribute("aria-expanded", "false");
    }

    const visible = all.filter((member) => (app.showKilled || !member.killed) && (advanced || member.provider !== "human"))
      .sort((a, b) => Number(a.killed) - Number(b.killed) ||
        displayMemberName(a.name, state, blindMap).localeCompare(displayMemberName(b.name, state, blindMap), undefined, { numeric: true }));
    const html = visible.map((member) => {
      const coordinator = member.provider === "human" || member.name === "coordinator";
      const name = displayMemberName(member.name, state, blindMap);
      const key = escapeHtml(name);
      const canManage = !blind && !coordinator && !member.killed;
      const tokens = member.tokens || {};
      const nonCached = Math.max(0, (Number(tokens.input) || 0) - (Number(tokens.cache_read) || 0));
      const log = member.activity_log ?? [];
      const modelId = `switch-model-${key}`;
      const hasDetails = !blind && (member.brief || member.last_error || member.activity || advanced);
      const summary = `${memberIdentity(member, name, blind)}
        <span class="team-detail"><span class="member-role">${escapeHtml(blind ? "Contestant" : member.role || "worker")}</span>
          ${blind ? "" : memberActivity(member, "data-member-activity")}</span>
        ${workerStatusPill(member)}`;
      const details = hasDetails ? `<details class="member-disclosure" data-preserve-key="member-${key}">
        <summary class="member-summary">${summary}</summary>
        <div class="member-row-detail">
          ${member.brief ? `<p class="member-brief">${escapeHtml(member.brief)}</p>` : ""}
          ${member.last_error && !member.killed ? `<p class="member-error-box">${escapeHtml(member.last_error)}</p>` : ""}
          ${advanced ? `<dl class="member-metrics">
            <div><dt>Route</dt><dd>${escapeHtml([member.model, member.effort, member.mode].filter(Boolean).join(" · "))}</dd></div>
            <div><dt>Rounds &amp; posts</dt><dd>${escapeHtml(String(member.board_turns ?? member.turns ?? 0))} rounds · ${escapeHtml(String(member.posts ?? 0))} posts</dd></div>
            <div><dt>Usage</dt><dd>${escapeHtml(formatTokens(nonCached))} new · ${escapeHtml(formatTokens(tokens.cache_read))} cached · ${escapeHtml(formatTokens(tokens.output))} output · ${escapeHtml(formatDuration(member.wall_ms))}</dd></div>
            ${member.worktree ? `<div><dt>Worktree</dt><dd>${escapeHtml(member.worktree)}${member.branch ? ` · ${escapeHtml(member.branch)}` : ""}</dd></div>` : ""}
            ${member.allow_mcp?.length ? `<div><dt>Worker MCP</dt><dd>${escapeHtml(member.allow_mcp.join(", "))}</dd></div>` : ""}
            ${member.failover ? `<div><dt>Rerouted from</dt><dd>${escapeHtml([member.failover.from_provider, member.failover.from_model].filter(Boolean).join(" · "))}</dd></div>` : ""}
            ${member.errors ? `<div><dt>Errors</dt><dd>${Number(member.errors)}</dd></div>` : ""}
          </dl>
          <details data-preserve-key="activity-${key}"><summary data-member-log-count="${key}">Recent activity${log.length ? ` (${log.length})` : ""}</summary>
            <ul class="activity-timeline" data-member-log="${key}">${renderActivityLogItems(log)}</ul></details>` : ""}
        </div>
      </details>` : `<div class="member-summary">${summary}</div>`;
      return `<article class="member-row${canManage ? " has-actions" : ""}" data-member-card="${key}">
        ${details}
        ${canManage ? `<details class="row-menu" data-preserve-key="actions-${key}">
          <summary class="btn btn-icon" aria-label="Actions for ${key}">⋯</summary>
          <div class="row-menu-content">
            ${state.bakeoff ? "" : `<details data-preserve-key="model-${key}">
              <summary>Switch model</summary>
              <label class="sr-only" for="${modelId}">Model for ${key}</label>
              <select id="${modelId}" name="${modelId}" class="select-input model-switch-select" data-switch-member="${key}">
                ${buildCatalogOptionsHtml(member.provider, member.model, member.effort)}
              </select>
            </details>`}
            ${member.status === "error" || member.last_error ? `<button type="button" data-retry-member="${key}">Retry turn</button>` : ""}
            <button type="button" data-stop-member="${key}"${member.status === "working" ? "" : " disabled"}>Stop turn</button>
            <button type="button" data-kill-member="${key}">Remove from swarm…</button>
          </div>
        </details>` : ""}
        ${canManage && app.pendingRemoval === member.name ? `<div class="apply-confirm-bar member-remove-confirm" role="group" aria-label="Remove ${key} from swarm">
          <p>Ends any active turn, discards queued wakeups, and removes active membership. ${member.worktree && !member.attempt_id ? "An eligible clean worktree can also be removed." : ""}</p>
          <div class="apply-confirm-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-cancel-remove="${key}">Cancel</button>
            <button type="button" class="btn btn-danger btn-sm" data-confirm-remove="${key}">Remove from swarm</button>
          </div>
        </div>` : ""}
      </article>`;
    }).join("");
    setHtml(dom.membersGrid, html || '<p class="hint-text">No members to display.</p>');
  }

  function syncAddMemberGuardrails() {
    if (!dom.addMemberRoute) return;
    let route = {};
    try {
      route = JSON.parse(dom.addMemberRoute.value || "{}");
    } catch {
      route = {};
    }
    const provider = route.provider || "codex";
    const chatOnly = isChatOnlyProvider(provider);
    const configuredCli = getConfiguredProviderEntry(provider);
    const writeOnlyCli = configuredCli?.type === "cli" && configuredCli.mode === "write";

    if (dom.addMemberMode) {
      if (chatOnly) {
        dom.addMemberMode.value = "read";
        dom.addMemberMode.disabled = true;
      } else if (writeOnlyCli) {
        dom.addMemberMode.value = "write";
        dom.addMemberMode.disabled = true;
      } else {
        dom.addMemberMode.disabled = false;
      }
    }
    if (dom.addMemberIsolation) {
      if (chatOnly) {
        dom.addMemberIsolation.value = "inherit";
        dom.addMemberIsolation.disabled = true;
      } else {
        dom.addMemberIsolation.disabled = false;
      }
    }

    const mode = dom.addMemberMode?.value || "write";
    if (!supportsMcpProfiles(provider)) {
      app.addMemberAllowMcp.clear();
    } else if (mode === "read") {
      const readSafeIds = new Set(
        (app.meta.worker_mcp_profiles || []).filter((p) => p.read_safe).map((p) => p.id),
      );
      for (const id of [...app.addMemberAllowMcp]) {
        if (!readSafeIds.has(id)) app.addMemberAllowMcp.delete(id);
      }
    }

    if (dom.addMemberRouteHint) {
      const note = chatOnly
        ? "Chat-only API route: locked to read mode & inherit workspace."
        : writeOnlyCli
          ? "Configured CLI declares mode: write (locked to write)."
          : "";
      dom.addMemberRouteHint.hidden = false;
      dom.addMemberRouteHint.innerHTML = `${renderCapabilityBadgesHtml(provider)}${note ? `<span>${escapeHtml(note)}</span>` : ""}`;
    }

    if (dom.addMemberMcpList) {
      dom.addMemberMcpList.innerHTML = renderMcpCheckboxesHtml({
        provider,
        mode,
        selected: [...app.addMemberAllowMcp],
        contextAttr: 'data-add-mcp-profile="true"',
      });
    }
  }

  function populateAddMemberRoutes() {
    if (!dom.addMemberRoute) return;
    const defaultItem = app.meta.catalog?.[0];
    dom.addMemberRoute.innerHTML = buildCatalogOptionsHtml(
      defaultItem?.provider || "codex",
      defaultItem?.model || "gpt-6.2-sol",
      defaultItem?.effort || "high",
    );
    syncAddMemberGuardrails();
  }

  function renderGcResults() {
    if (!dom.gcResults) return;
    const res = app.gcLastResult;
    if (!res) {
      dom.gcResults.hidden = true;
      dom.gcResults.innerHTML = "";
      return;
    }
    const items = Array.isArray(res.results)
      ? res.results
      : Array.isArray(res.attempts)
        ? res.attempts
        : [];
    const removedCount =
      res.summary?.removed ?? items.filter((a) => a.removed).length;
    const retainedCount =
      res.summary?.retained ?? items.filter((a) => !a.removed).length;
    const totalCount = res.summary?.total ?? items.length;

    dom.gcResults.hidden = false;
    dom.gcResults.innerHTML = `
      <div><strong>GC complete:</strong> ${escapeHtml(String(removedCount))} reclaimed · ${escapeHtml(String(retainedCount))} retained (${escapeHtml(String(totalCount))} checked)</div>
      ${
        items.length > 0
          ? `<ul class="gc-result-list">${items
              .map(
                (a) => `<li class="gc-result-item">
                  <span>${escapeHtml(a.swarm_id || "")}/${escapeHtml(a.attempt_id || "")}</span>
                  <span class="pill ${a.removed ? "pill-verdict-pass" : "pill-verdict-pending"}">${a.removed ? "removed" : escapeHtml(a.reason || "retained")}</span>
                </li>`,
              )
              .join("")}</ul>`
          : '<span class="hint-text">No managed detached worktrees needed cleanup.</span>'
      }
    `;
  }

  async function handleRunGc() {
    if (app.gcRunning) return;
    const scope = dom.gcScope?.value || "swarm";
    const force = Boolean(dom.gcForce?.checked);
    const body = { force };
    if (scope === "swarm" && app.activeSwarmId) {
      body.swarm_id = app.activeSwarmId;
    }

    app.gcRunning = true;
    if (dom.btnRunGc) {
      dom.btnRunGc.disabled = true;
      dom.btnRunGc.textContent = "Running GC…";
    }
    try {
      const res = await apiFetch("./api/gc", { method: "POST", body });
      app.gcLastResult = res;
      renderGcResults();
      const items = Array.isArray(res?.results)
        ? res.results
        : Array.isArray(res?.attempts)
          ? res.attempts
          : [];
      const removed = res?.summary?.removed ?? items.filter((a) => a.removed).length;
      showToast(`Worktree GC finished: ${removed} reclaimed.`, "ok");
      if (app.snapshot?.state?.bakeoff) {
        void fetchBakeoffReport(
          app.snapshot.state.id,
          isBlindModeActive(app.snapshot.state),
          false,
        );
      }
    } catch (err) {
      showToast(`Worktree GC failed: ${err.message}`, "error");
    } finally {
      app.gcRunning = false;
      if (dom.btnRunGc) {
        dom.btnRunGc.disabled = false;
        dom.btnRunGc.textContent = "Run GC";
      }
    }
  }

  // --------------------------------------------------------------------------
  // TAB 4: Graph (window.CrossSwarmGraph Integration)
  // --------------------------------------------------------------------------
  function ensureGraphMounted() {
    if (!dom.graphHost) return false;
    if (app.graphMounted) return true;

    const api = window.CrossSwarmGraph;
    if (!api || typeof api.mount !== "function") {
      dom.graphHost.innerHTML = `
        <div class="graph-fallback">
          <strong>Interactive Graph Module Not Loaded</strong>
          <span>Waiting for <code>ui/graph.js</code> (<code>window.CrossSwarmGraph</code>).</span>
        </div>`;
      return false;
    }

    try {
      dom.graphHost.innerHTML = "";
      api.mount(dom.graphHost, {
        theme: getEffectiveTheme(),
        onSelectSeq: (seq) => {
          if (seq) jumpToSeq(seq);
        },
        onSelectMessage: (seq) => {
          if (seq) jumpToSeq(seq);
        },
      });
      app.graphMounted = true;
      return true;
    } catch (err) {
      dom.graphHost.innerHTML = `
        <div class="graph-fallback">
          <strong>Graph failed to mount</strong>
          <span>${escapeHtml(err?.message || String(err))}</span>
        </div>`;
      return false;
    }
  }

  function buildBlindedGraphSnapshot(snap) {
    const state = snap.state;
    const blindMap = buildBlindIdentityMap(state);
    const channels = boardChannels();
    const mask = boardTextMask(blindMap, channels);
    const channelLabels = new Map(channels.map(({ channel, label }) => [channel, label]));
    const name = (handle) => displayMemberName(handle, state, blindMap);
    const members = Object.fromEntries(Object.entries(state.members || {}).flatMap(([id, member]) => {
      const alias = name(id);
      if (alias === "Candidate") return [];
      return [[alias, {
        name: alias,
        provider: "neutral",
        role: id === "coordinator" ? "coordinator" : "contestant",
        status: member.status,
        killed: member.killed,
        channels: (member.channels || []).map((channel) => channelLabels.get(channel)).filter(Boolean),
      }]];
    }));
    const messages = (snap.messages || []).map((msg) => ({
      seq: msg.seq,
      agent: name(msg.agent),
      text: boardMessagePreview(msg.text, mask),
      channel: channelLabels.get(msg.channel) || "main",
      mentions: (msg.mentions || []).map(name),
      channel_mentions: (msg.channel_mentions || []).map((channel) => channelLabels.get(channel)).filter(Boolean),
      all: msg.all,
    }));
    const edges = (snap.graph?.edges || []).map(({ from, to, direct, viaAll, count }) => ({
      from: name(from), to: name(to), direct, viaAll, count,
    }));
    return {
      blind: true,
      state: { id: state.id, title: maskTextForBlind(state.title, blindMap), members },
      messages,
      graph: { edges },
    };
  }

  function updateGraphView() {
    if (!app.snapshot?.state) return;
    if (app.activeTab === "graph") ensureGraphMounted();
    if (!app.graphMounted) return;
    app.graphDirty = false;
    try {
      const payload = isBlindModeActive(app.snapshot.state)
        ? buildBlindedGraphSnapshot(app.snapshot)
        : {
            advanced: advancedDetails(),
            state: app.snapshot.state,
            messages: [...(app.snapshot.messages || [])],
            graph: app.snapshot.graph || { nodes: [], edges: [] },
          };
      window.CrossSwarmGraph?.update?.(payload);
    } catch {
      // Never let graph render error break app loop
    }
  }

  function syncGraphTheme() {
    if (!app.graphMounted) return;
    try {
      window.CrossSwarmGraph?.setTheme?.(getEffectiveTheme());
    } catch {
      // ignore
    }
  }

  // --------------------------------------------------------------------------
  // TAB 5: Raw & Telemetry (Lazy /api/swarms/:id/raw)
  // --------------------------------------------------------------------------
  function renderTelemetry() {
    if (!dom.telemetryTbody || !dom.telemetryTfoot) return;
    const snap = app.snapshot;
    if (!snap?.state || isBlindModeActive(snap.state)) {
      dom.telemetryTbody.innerHTML = "";
      dom.telemetryTfoot.innerHTML = "";
      dom.telemetryUpdatedLabel.textContent = "";
      return;
    }

    if (dom.telemetryUpdatedLabel) {
      dom.telemetryUpdatedLabel.textContent = snap.state.updated_at
        ? `Updated ${formatRelativeTime(snap.state.updated_at)}`
        : "";
    }

    const totals = Object.values(snap.providerTotals || {}).sort(
      (a, b) => providerMeta(a.provider).order - providerMeta(b.provider).order,
    );

    const agg = {
      members: 0,
      turns: 0,
      non_cached: 0,
      cache_read: 0,
      output: 0,
      input: 0,
      wall_ms: 0,
    };

    dom.telemetryTbody.innerHTML = totals
      .map((t) => {
        const nonCached =
          t.non_cached ?? Math.max(0, (t.input || 0) - (t.cache_read || 0));
        agg.members += Number(t.members) || 0;
        agg.turns += Number(t.turns) || 0;
        agg.non_cached += nonCached;
        agg.cache_read += Number(t.cache_read) || 0;
        agg.output += Number(t.output) || 0;
        agg.input += Number(t.input) || 0;
        agg.wall_ms += Number(t.wall_ms) || 0;

        const info = providerMeta(t.provider);
        return `<tr>
          <td>
            <span class="provider-cell">
              <span class="provider-dot" data-provider="${escapeHtml(t.provider)}"${providerStyleAttr(t.provider)}></span>
              <span>${escapeHtml(info.label)}</span>
            </span>
          </td>
          <td class="num">${escapeHtml(String(t.members || 0))}</td>
          <td class="num">${escapeHtml(String(t.turns || 0))}</td>
          <td class="num">${escapeHtml(formatTokens(nonCached))}</td>
          <td class="num">${escapeHtml(formatTokens(t.cache_read || 0))}</td>
          <td class="num">${escapeHtml(formatTokens(t.output || 0))}</td>
          <td class="num">${escapeHtml(formatTokens(t.input || 0))}</td>
          <td class="num">${escapeHtml(formatDuration(t.wall_ms || 0))}</td>
        </tr>`;
      })
      .join("");

    dom.telemetryTfoot.innerHTML = `<tr>
      <td>Total</td>
      <td class="num">${escapeHtml(String(agg.members))}</td>
      <td class="num">${escapeHtml(String(agg.turns))}</td>
      <td class="num">${escapeHtml(formatTokens(agg.non_cached))}</td>
      <td class="num">${escapeHtml(formatTokens(agg.cache_read))}</td>
      <td class="num">${escapeHtml(formatTokens(agg.output))}</td>
      <td class="num">${escapeHtml(formatTokens(agg.input))}</td>
      <td class="num">${escapeHtml(formatDuration(agg.wall_ms))}</td>
    </tr>`;
  }

  function formatRawText(fileKey, rawData) {
    if (!rawData) return "";
    if (fileKey === "members") {
      return JSON.stringify(rawData.members ?? {}, null, 2);
    }
    const arr = Array.isArray(rawData[fileKey]) ? rawData[fileKey] : [];
    if (arr.length === 0) return "(empty)";
    return arr.map((row) => JSON.stringify(row)).join("\n");
  }

  function renderRawCodeView() {
    if (!dom.rawCodeView) return;
    if (isBlindModeActive()) {
      dom.rawCodeView.textContent = "";
      dom.rawMetaInfo.textContent = "";
      return;
    }
    if (!app.activeSwarmId) {
      dom.rawCodeView.textContent = "Select a swarm to inspect raw files.";
      if (dom.rawMetaInfo) dom.rawMetaInfo.textContent = "";
      return;
    }
    if (app.rawLoading) {
      dom.rawCodeView.textContent = "Loading raw files...";
      return;
    }
    if (!app.rawData || app.rawSwarmId !== app.activeSwarmId) {
      dom.rawCodeView.textContent = "Click Refresh to load raw files.";
      return;
    }
    const text = formatRawText(app.rawFile, app.rawData);
    dom.rawCodeView.textContent = text;
    if (dom.rawMetaInfo) {
      const lines = text ? text.split("\n").length : 0;
      const staleTag = app.rawStale ? " · new events available" : "";
      dom.rawMetaInfo.textContent = `${lines} line${lines === 1 ? "" : "s"}${staleTag}`;
    }
  }

  async function fetchRawData(force = false) {
    if (!app.activeSwarmId || isBlindModeActive()) return;
    if (
      !force &&
      app.rawData &&
      app.rawSwarmId === app.activeSwarmId &&
      !app.rawStale
    ) {
      renderRawCodeView();
      return;
    }
    const targetId = app.activeSwarmId;
    const request = { targetId };
    app.rawRequest = request;
    app.rawLoading = true;
    renderRawCodeView();
    try {
      const data = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}/raw`);
      if (app.rawRequest === request && app.activeSwarmId === targetId && !isBlindModeActive()) {
        app.rawData = data;
        app.rawSwarmId = targetId;
        app.rawStale = false;
      }
    } catch (err) {
      if (app.rawRequest === request && !isBlindModeActive()) showToast(`Failed to fetch raw files: ${err.message}`, "error");
    } finally {
      if (app.rawRequest === request) {
        app.rawRequest = null;
        app.rawLoading = false;
        renderRawCodeView();
      }
    }
  }

  async function exportDebug(download) {
    const swarmId = app.activeSwarmId;
    if (!swarmId || isBlindModeActive()) return;
    try {
      const data = download
        ? await apiFetch(`./api/swarms/${encodeURIComponent(swarmId)}/raw`)
        : { state: app.snapshot.state, providerTotals: app.snapshot.providerTotals, events: app.snapshot.events };
      if (app.activeSwarmId !== swarmId || isBlindModeActive()) return;
      const text = JSON.stringify(data, null, 2);
      if (download) {
        const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = `${swarmId}-logs.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        await navigator.clipboard.writeText(text);
        showToast("Debug info copied.", "ok");
      }
    } catch {
      if (app.activeSwarmId === swarmId && !isBlindModeActive()) showToast("Could not export debug info.", "error");
    }
  }

  // --------------------------------------------------------------------------
  // Tab Switching & Full ARIA Keyboard Nav (ArrowLeft/Right/Home/End)
  // --------------------------------------------------------------------------
  function switchTab(nextTab, focusTabBtn = false) {
    if (!TABS.includes(nextTab)) return;
    if (nextTab !== "raw") app.inspectOnce = false;
    else if (!advancedDetails()) app.inspectOnce = true;
    app.activeTab = nextTab;
    renderChrome();
    const selected = dom.tabButtons.find((btn) => btn.dataset.tab === nextTab);
    if (focusTabBtn) selected?.focus();
    selected?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: scrollBehavior() });
    const hasSwarm = Boolean(app.snapshot?.state);

    if (nextTab === "board" && app.followLatest) {
      requestAnimationFrame(() => scrollBoardToBottom(false));
    }
    if (nextTab === "graph" && hasSwarm) {
      requestAnimationFrame(() => {
        ensureGraphMounted();
        updateGraphView();
      });
    }
    if (nextTab === "raw" && hasSwarm) {
      void fetchRawData(false);
    }
  }

  function renderAll() {
    renderSwarmSelect();
    renderChrome();
    renderProviderAlertBanner();
    renderTabBadges();
    renderOverview();
    renderBoard(false);
    renderMembers();
    renderTelemetry();
    if (app.activeTab === "raw" && app.activeSwarmId) {
      renderRawCodeView();
    }
  }

  // --------------------------------------------------------------------------
  // Swarm Lifecycle Actions
  // --------------------------------------------------------------------------
  async function loadMeta() {
    try {
      const meta = await apiFetch("./api/meta");
      app.meta = {
        providers: meta?.providers || {},
        catalog: Array.isArray(meta?.catalog) ? meta.catalog : [],
        patterns: Array.isArray(meta?.patterns) ? meta.patterns : [],
        homeDir: meta?.homeDir || "",
        worker_mcp_profiles: Array.isArray(meta?.worker_mcp_profiles)
          ? meta.worker_mcp_profiles
          : app.meta.worker_mcp_profiles || [],
      };
      renderEmptyProviders();
      populateAddMemberRoutes();
    } catch (err) {
      showToast(`Failed to load metadata: ${err.message}`, "error");
    }
  }

  async function refreshSwarmList() {
    try {
      const data = await apiFetch("./api/swarms");
      app.swarms = Array.isArray(data?.swarms) ? data.swarms : [];
      app.globalAlerts = Array.isArray(data?.provider_alerts) ? data.provider_alerts : [];
      renderSwarmSelect();
      renderProviderAlertBanner();
    } catch {
      // ignore transient poll error
    }
  }

  async function selectSwarm(swarmId) {
    rememberDraft();
    closeStream();
    const selection = { swarmId };
    app.selection = selection;
    app.activeSwarmId = swarmId || null;
    app.snapshot = null;
    app.sendChannel = app.sendChannelBySwarm.get(swarmId) || "main";
    app.followLatest = true;
    app.boardRenderKey = "";
    app.inspectOnce = false;
    app.rawRequest = null;
    app.rawLoading = false;
    app.rawData = null;
    app.rawSwarmId = null;
    app.rawStale = false;
    app.unseenCount = 0;
    app.expandedSeqs.clear();
    clearBoardFilters();
    app.pendingRemoval = null;
    app.pendingReveal = false;
    app.bakeoffReport = null;
    app.bakeoffReportSwarmId = null;
    app.bakeoffReportAnonymized = null;
    app.bakeoffExpandedDiffs.clear();
    app.bakeoffRequest = null;
    app.bakeoffLoading = false;
    app.pendingApplyKey = null;
    app.gcLastResult = null;
    renderGcResults();

    try {
      if (swarmId) localStorage.setItem(SWARM_STORAGE_KEY, swarmId);
      else localStorage.removeItem(SWARM_STORAGE_KEY);
    } catch {
      // ignore
    }

    renderSwarmSelect();
    renderChrome();
    // A newly selected swarm has no visible composer until its snapshot arrives.
    dom.boardComposerInput.value = "";
    dom.mentionSuggestions.hidden = true;

    if (!swarmId) {
      renderAll();
      return;
    }

    try {
      const snap = await apiFetch(`./api/swarms/${encodeURIComponent(swarmId)}`);
      if (app.selection !== selection) return;
      app.activeTab = snap.state?.bakeoff ? "overview" : "board";
      applyFullSnapshot(snap);
      showDraft();
      connectStream(swarmId);
      if (app.activeTab === "raw") {
        void fetchRawData(true);
      }
    } catch (err) {
      if (app.selection !== selection) return;
      showToast(`Failed to load swarm: ${err.message}`, "error");
      renderAll();
    }
  }

  async function runDemoSwarm() {
    const btns = [dom.btnRunDemo, dom.emptyBtnDemo].filter(Boolean);
    for (const b of btns) b.disabled = true;
    try {
      const res = await apiFetch("./api/swarms/demo", { method: "POST", body: {} });
      const swarm = res?.swarm;
      if (swarm?.id) {
        showToast("Demo Maker ↔ Breaker swarm launched!", "ok");
        await refreshSwarmList();
        await selectSwarm(swarm.id);
      }
    } catch (err) {
      showToast(`Failed to launch demo: ${err.message}`, "error");
    } finally {
      for (const b of btns) b.disabled = false;
    }
  }

  async function sendBoardMessage() {
    const swarmId = app.activeSwarmId;
    if (!swarmId || !app.snapshot) return;
    const channel = app.sendChannel;
    const key = draftKey(swarmId, channel);
    rememberDraft();
    const draft = app.drafts.get(key);
    const text = draft?.trim();
    if (!text || app.sendingDrafts.has(key)) return;
    app.sendingDrafts.add(key);
    dom.boardComposerSend.disabled = true;
    try {
      await apiFetch(
        `./api/swarms/${encodeURIComponent(swarmId)}/messages`,
        {
          method: "POST",
          body: { agent: "coordinator", text, channel: channel || "main" },
        },
      );
      if (app.drafts.get(key) === draft) {
        app.drafts.delete(key);
        if (draftKey() === key) dom.boardComposerInput.value = "";
      }
      if (draftKey() === key && app.activeTab === "board") {
        app.followLatest = true;
        scrollBoardToBottom(true);
        dom.boardComposerInput.focus();
      }
    } catch (err) {
      if (app.activeSwarmId === swarmId) showToast(`Failed to post message: ${isBlindModeActive() ? "Try again." : err.message}`, "error");
    } finally {
      app.sendingDrafts.delete(key);
      if (draftKey() === key) dom.boardComposerSend.disabled = false;
    }
  }

  async function runControlAction(action, extra = {}) {
    const { activeSwarmId: targetId, selection } = app;
    const stillSelected = () => app.selection === selection && app.activeSwarmId === targetId &&
      app.snapshot?.state?.id === targetId;
    if (!targetId || !stillSelected()) return;
    try {
      const res = await apiFetch(
        `./api/swarms/${encodeURIComponent(targetId)}/control`,
        { method: "POST", body: { action, ...extra } },
      );
      if (!stillSelected() || (res?.state && res.state.id !== targetId)) return;
      if (res?.state) {
        app.snapshot.state = res.state;
        syncSwarmSummaryFromState(res.state, app.snapshot.head);
        renderChrome();
        renderProviderAlertBanner();
        renderOverview();
        renderMembers();
      }
      if (action === "pause") showToast("Swarm paused.", "info");
      if (action === "resume") showToast("Swarm resumed.", "ok");
      if (action === "title") showToast("Swarm renamed.", "ok");
      if (action === "extend_rounds") showToast(`Raised max rounds to ${res?.state?.max_rounds || "new limit"}.`, "ok");
      if (action === "ack_alert") showToast("Alert dismissed.", "info");
      if (action === "complete") showToast("Swarm marked completed.", "ok");
    } catch (err) {
      if (stillSelected()) showToast(`Control action failed: ${isBlindModeActive() ? "Try again." : err.message}`, "error");
    }
  }

  // --------------------------------------------------------------------------
  // Inline Title Rename
  // --------------------------------------------------------------------------
  function beginTitleEdit() {
    if (!app.snapshot?.state || isBlindModeActive()) return;
    dom.swarmTitleBtn.hidden = true;
    $("swarm-rename-form").hidden = false;
    dom.swarmTitleInput.value = app.snapshot.state.title || "";
    dom.swarmTitleInput.focus();
    dom.swarmTitleInput.select();
  }

  async function commitTitleEdit(save) {
    const form = $("swarm-rename-form");
    if (form.hidden) return;
    const nextTitle = dom.swarmTitleInput.value.trim();
    const prevTitle = app.snapshot?.state?.title || "";
    form.hidden = true;
    dom.swarmTitleInput.value = "";
    dom.swarmTitleBtn.hidden = false;
    if (save && !isBlindModeActive() && nextTitle && nextTitle !== prevTitle) {
      await runControlAction("title", { title: nextTitle });
    }
  }

  // --------------------------------------------------------------------------
  // New Swarm Modal (Presets, Sealed/Bake-Off Mode, Auto-Recommend, Lineup)
  // --------------------------------------------------------------------------
  function getFirstBakeoffEligibleRoute() {
    const eligible = (app.meta.catalog || []).find((item) =>
      isBakeoffEligibleProvider(item.provider) && app.meta.providers[item.provider]?.available !== false,
    );
    return eligible || {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      tier: "sol-high",
    };
  }

  function enforceLineupEntryGuardrails(entry, { isBakeoff = false } = {}) {
    if (!entry) return;
    if (!Array.isArray(entry.allow_mcp)) entry.allow_mcp = [];
    if (isBakeoff) {
      if (!isBakeoffEligibleProvider(entry.provider)) {
        const fb = getFirstBakeoffEligibleRoute();
        entry.provider = fb.provider;
        entry.model = fb.model;
        entry.effort = fb.effort || "";
        entry.tier = fb.tier || "";
      }
      entry.mode = "write";
      entry.isolation = "worktree";
    } else if (isChatOnlyProvider(entry.provider)) {
      entry.mode = "read";
      entry.isolation = "inherit";
    } else {
      const cfg = getConfiguredProviderEntry(entry.provider);
      if (cfg?.type === "cli" && cfg.mode === "write") {
        entry.mode = "write";
      }
    }
    if (!supportsMcpProfiles(entry.provider)) {
      entry.allow_mcp = [];
    } else if (entry.mode === "read") {
      const readSafeIds = new Set(
        (app.meta.worker_mcp_profiles || []).filter((p) => p.read_safe).map((p) => p.id),
      );
      entry.allow_mcp = entry.allow_mcp.filter((id) => readSafeIds.has(id));
    }
  }

  const launchFields = [
    dom.newSwarmTitle, dom.newSwarmGoal, dom.newSwarmCwd, dom.newSwarmRounds,
    dom.newSwarmConcurrent, dom.newSwarmBudget, dom.newSwarmFailover, dom.newSwarmCheckCmd,
    dom.newSwarmAdvCmd, dom.newSwarmFrozenPaths, dom.newSwarmEvidenceTimeout, dom.newSwarmInitialBrief,
    dom.newSwarmUseMock, dom.newSwarmAutostart, dom.newSwarmCompactPacket,
  ];

  function launchSummary() {
    const cwd = dom.newSwarmCwd.value.trim();
    const budget = Number(dom.newSwarmBudget.value);
    const settings = [
      cwd || "Server workspace",
      `${Number(dom.newSwarmRounds.value) || 12} rounds`,
      `${Number(dom.newSwarmConcurrent.value) || 3} at once`,
      budget >= 1000 ? `Pause when usage reaches ${formatTokens(budget)} tokens` : "No usage cap",
      dom.newSwarmFailover.value === "pause" ? "Pause on provider error" : "Auto-reroute on provider error",
      ...(dom.newSwarmUseMock.checked ? ["Mock routes"] : []),
      ...(!dom.newSwarmAutostart.checked ? ["Manual kickoff"] : []),
    ];
    const text = settings.join(" · ");
    dom.launchSettingsSummary.textContent = text;
    dom.launchSettingsSummary.title = text;
    dom.launchRouteSummary.textContent = app.launchSubstitutions.length ? `Route changes: ${app.launchSubstitutions.join(" · ")}` : "";
    dom.launchRouteSummary.hidden = app.launchSubstitutions.length === 0;
    $("frozen-paths-warning").hidden = app.launchMode !== "bakeoff" ||
      parseFrozenPathsInput(dom.newSwarmFrozenPaths.value).length > 0;
  }

  function fitLineupToLaunchMode() {
    const isBakeoff = app.launchMode === "bakeoff";
    for (const entry of app.modalLineup) {
      const before = [entry.provider, entry.model].join("/");
      enforceLineupEntryGuardrails(entry, { isBakeoff });
      const after = [entry.provider, entry.model].join("/");
      if (before !== after) app.launchSubstitutions.push(`${entry.name} uses ${after} in place of ${before}`);
    }
  }

  function captureLaunchDraft() {
    return {
      fields: launchFields.map((field) => field.type === "checkbox" ? field.checked : field.value),
      lineup: structuredClone(app.modalLineup),
      pattern: app.selectedPatternId,
      substitutions: [...app.launchSubstitutions],
    };
  }

  function setLaunchMode(mode, initial = false) {
    const next = ["standard", "sealed", "bakeoff"].includes(mode) ? mode : "standard";
    if (!initial && next === app.launchMode) return;
    const priorMode = app.launchMode;
    const priorDraft = captureLaunchDraft();
    if (!initial) app.launchDrafts.set(priorMode, priorDraft);
    app.launchMode = next;

    const saved = app.launchDrafts.get(next);
    const draft = saved || priorDraft;
    launchFields.forEach((field, index) => {
      if (field.type === "checkbox") field.checked = draft.fields[index];
      else field.value = draft.fields[index];
    });
    app.selectedPatternId = draft.pattern;
    app.modalLineup = structuredClone(draft.lineup);
    app.launchSubstitutions = saved ? [...saved.substitutions] : [];
    const isBakeoff = next === "bakeoff";
    if (!saved) {
      dom.newSwarmFailover.value = isBakeoff ? "pause" : "auto";
      if (priorMode === "bakeoff" && !isBakeoff && !initial) selectModalPreset(draft.pattern);
    }

    for (const button of dom.launchModeTabs.querySelectorAll("[data-launch-mode]")) {
      button.setAttribute("aria-pressed", String(button.dataset.launchMode === next));
    }
    dom.modalBakeoffSection.hidden = !isBakeoff;
    $("bakeoff-advanced-fields").hidden = !isBakeoff;
    dom.modalPatternSection.hidden = isBakeoff;
    dom.launchModeBanner.hidden = next === "standard";
    dom.launchModeBanner.textContent = isBakeoff
      ? "Contestants work in isolated Git worktrees from the same clean commit."
      : next === "sealed" ? "Workers see their own posts until you reveal peer posts." : "";
    dom.recommendRationale.hidden = true;
    fitLineupToLaunchMode();
    renderModalPresets();
    renderModalLineup();
  }

  function openNewSwarmModal() {
    if (app.modalOpen || app.providersDrawerOpen) return;
    app.lastFocusBeforeModal = document.activeElement;
    app.modalOpen = true;
    dom.modal.hidden = false;
    $("app").inert = true;
    if (!app.modalLineup.length && !app.launchDrafts.size) {
      if (!dom.newSwarmCwd.value && !isBlindModeActive()) dom.newSwarmCwd.value = app.snapshot?.state?.cwd || "";
      const pattern = app.meta.patterns.find(({ id }) => id === "maker_breaker")?.id ?? app.meta.patterns[0]?.id ?? "custom";
      app.launchMode = "standard";
      selectModalPreset(pattern);
      setLaunchMode("standard", true);
    } else {
      launchSummary();
    }
    dom.newSwarmTitle.focus();
  }

  function closeNewSwarmModal() {
    if (!app.modalOpen) return;
    app.modalOpen = false;
    dom.modal.hidden = true;
    $("app").inert = false;
    app.lastFocusBeforeModal?.focus();
  }

  function keepFocusInDialog(event, dialog) {
    if (event.key !== "Tab") return;
    const controls = Array.from(dialog.querySelectorAll("button, summary, input, textarea, select, a[href], [tabindex]"))
      .filter((element) => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (!first) return;
    if (!controls.includes(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  function renderModalPresets() {
    if (!dom.presetGrid) return;
    const patterns = app.meta.patterns || [];
    dom.presetGrid.innerHTML = patterns
      .map((p) => {
        const id = p.id || p.key;
        const checked = id === app.selectedPatternId;
        const count = Array.isArray(p.members) ? p.members.length : 0;
        return `<button type="button" class="preset-card" role="radio" aria-checked="${checked ? "true" : "false"}" data-preset-id="${escapeHtml(id)}">
          <span class="preset-name">${escapeHtml(p.name || p.label || id)}</span>
          <span class="preset-tagline">${escapeHtml(p.tagline || p.description || "")}</span>
          <span class="preset-meta">${escapeHtml(String(count))} AI · ${escapeHtml(String(p.max_rounds || 12))} rounds</span>
        </button>`;
      })
      .join("");
  }

  function selectModalPreset(patternId) {
    app.selectedPatternId = patternId;
    app.launchSubstitutions = [];
    const preset = (app.meta.patterns || []).find(
      (p) => p.id === patternId || p.key === patternId,
    );
    if (preset) {
      if (dom.newSwarmRounds) dom.newSwarmRounds.value = String(preset.max_rounds || 12);
      if (dom.newSwarmConcurrent)
        dom.newSwarmConcurrent.value = String(preset.max_concurrent || 3);
      app.modalLineup = (preset.members || []).map((m) => {
        const entry = {
          name: m.name || "worker",
          provider: m.provider || "codex",
          model: m.model || "gpt-6.2-sol",
          effort: m.effort || "",
          tier: m.tier || "",
          role: m.role || "worker",
          mode: m.mode === "read" ? "read" : "write",
          isolation: m.isolation === "worktree" ? "worktree" : "inherit",
          brief: m.brief || "",
          allow_mcp: Array.isArray(m.allow_mcp) ? [...m.allow_mcp] : [],
        };
        enforceLineupEntryGuardrails(entry, { isBakeoff: app.launchMode === "bakeoff" });
        return entry;
      });
    }
    renderModalPresets();
    renderModalLineup();
  }

  function renderModalLineup() {
    if (!dom.lineupList) return;
    launchSummary();
    const isBakeoff = app.launchMode === "bakeoff";
    if (dom.lineupGuardrailNote) {
      dom.lineupGuardrailNote.hidden = !isBakeoff;
      dom.lineupGuardrailNote.textContent = isBakeoff
        ? "Chat-only OpenAI API routes are excluded from Bake-Off contestant picks. Every contestant runs write-capable CLI in an isolated worktree."
        : "";
    }
    if (app.modalLineup.length === 0) {
      dom.lineupList.innerHTML =
        '<div class="hint-text">No workers configured. Click "+ Add Member" to add one.</div>';
      return;
    }

    setHtml(dom.lineupList, app.modalLineup
      .map((m, idx) => {
        enforceLineupEntryGuardrails(m, { isBakeoff });
        const chatOnly = isChatOnlyProvider(m.provider);
        const cfg = getConfiguredProviderEntry(m.provider);
        const writeOnlyCli = cfg?.type === "cli" && cfg.mode === "write";
        const modeDisabled = isBakeoff || chatOnly || writeOnlyCli;
        const isoDisabled = isBakeoff || chatOnly;
        const lockNote = isBakeoff
          ? "Bake-Off contestant (write · worktree)"
          : chatOnly
            ? "Chat-only API: locked to read & inherit"
            : writeOnlyCli
              ? "Configured CLI declares write mode"
              : "";

        return `<div class="lineup-row" data-lineup-idx="${idx}">
          <div class="lineup-row-top">
            <input type="text" class="text-input" name="worker-name" data-field="name" value="${escapeHtml(m.name)}" placeholder="handle" aria-label="Member name" required />
            <select class="select-input" name="worker-route" data-field="route" aria-label="Provider and model">
              ${buildCatalogOptionsHtml(m.provider, m.model, m.effort, { bakeoffOnly: isBakeoff })}
            </select>
            <button type="button" class="btn btn-icon" data-remove-lineup="${idx}" aria-label="Remove member ${escapeHtml(m.name)}" title="Remove member">×</button>
          </div>
          <details class="lineup-settings" data-preserve-key="lineup-${idx}">
            <summary>Worker settings</summary>
            <div class="modal-meta-grid">
            <input type="text" class="text-input" name="worker-role" data-field="role" value="${escapeHtml(m.role)}" placeholder="role" aria-label="Member role" />
            <select class="select-input" name="worker-mode" data-field="mode" aria-label="Access mode"${modeDisabled ? " disabled" : ""}>
              <option value="write"${m.mode === "write" ? " selected" : ""}>write</option>
              <option value="read"${m.mode === "read" ? " selected" : ""}>read</option>
            </select>
            <select class="select-input" name="worker-isolation" data-field="isolation" aria-label="Workspace isolation"${isoDisabled ? " disabled" : ""}>
              <option value="inherit"${m.isolation === "inherit" ? " selected" : ""}>inherit</option>
              <option value="worktree"${m.isolation === "worktree" ? " selected" : ""}>worktree</option>
            </select>
            </div>
          <div class="lineup-row-sub">
            <div class="lineup-caps-row">
              ${renderCapabilityBadgesHtml(m.provider)}
              ${lockNote ? `<span class="hint-text">${escapeHtml(lockNote)}</span>` : ""}
            </div>
          </div>
          <div class="mcp-checkbox-list" aria-label="Worker MCP profiles for ${escapeHtml(m.name)}">
            ${renderMcpCheckboxesHtml({
              provider: m.provider,
              mode: m.mode,
              selected: m.allow_mcp || [],
              contextAttr: `data-lineup-mcp-idx="${idx}"`,
            })}
          </div>
          <input type="text" class="text-input lineup-brief-input" name="worker-brief" data-field="brief" value="${escapeHtml(m.brief)}" placeholder="Brief / role instructions..." aria-label="Member brief" />
          </details>
        </div>`;
      })
      .join(""));
  }

  async function handleAutoRecommend() {
    const mode = app.launchMode;
    const task = (dom.newSwarmGoal?.value || dom.newSwarmTitle?.value || "").trim();
    if (!task) {
      showToast("Enter a title or goal first so we can recommend a pattern.", "warn");
      dom.newSwarmGoal?.focus();
      return;
    }
    dom.btnAutoRecommend.disabled = true;
    try {
      const rec = await apiFetch("./api/recommend", {
        method: "POST",
        body: { task, useMock: Boolean(dom.newSwarmUseMock?.checked) },
      });
      if (rec?.pattern && app.modalOpen && app.launchMode === mode) {
        app.selectedPatternId = rec.pattern;
        if (dom.newSwarmRounds && rec.max_rounds) {
          dom.newSwarmRounds.value = String(rec.max_rounds);
        }
        if (dom.newSwarmConcurrent && rec.max_concurrent) {
          dom.newSwarmConcurrent.value = String(rec.max_concurrent);
        }
        if (Array.isArray(rec.members) && rec.members.length > 0) {
          app.modalLineup = rec.members.map((m) => {
            const entry = {
              name: m.name || "worker",
              provider: m.provider || "codex",
              model: m.model || "gpt-6.2-sol",
              effort: m.effort || "",
              tier: m.tier || "",
              role: m.role || "worker",
              mode: m.mode === "read" ? "read" : "write",
              isolation: m.isolation === "worktree" ? "worktree" : "inherit",
              brief: m.brief || "",
              allow_mcp: Array.isArray(m.allow_mcp) ? [...m.allow_mcp] : [],
            };
            enforceLineupEntryGuardrails(entry, { isBakeoff: app.launchMode === "bakeoff" });
            return entry;
          });
        }
        renderModalPresets();
        renderModalLineup();
        if (dom.recommendRationale && rec.rationale) {
          dom.recommendRationale.hidden = false;
          dom.recommendRationale.textContent = `Recommended "${getPatternLabel(rec.pattern)}": ${rec.rationale}`;
        }
      }
    } catch (err) {
      showToast(`Recommendation failed: ${err.message}`, "error");
    } finally {
      dom.btnAutoRecommend.disabled = false;
    }
  }

  async function handleLaunchSwarm(ev) {
    ev.preventDefault();
    if (dom.modalLaunchBtn.disabled) return;
    const isBakeoff = app.launchMode === "bakeoff";
    const isSealed = app.launchMode === "sealed";
    const title = dom.newSwarmTitle?.value.trim() || "";
    const goalLine = dom.newSwarmGoal?.value.trim() || "";
    const cwd = dom.newSwarmCwd?.value.trim() || "";
    const maxRounds = Math.max(1, Number(dom.newSwarmRounds?.value) || 12);
    const maxConcurrent = Math.max(1, Number(dom.newSwarmConcurrent?.value) || 3);
    const budgetRaw = Number(dom.newSwarmBudget?.value);
    const budgetTokens = Number.isFinite(budgetRaw) && budgetRaw >= 1000 ? Math.floor(budgetRaw) : undefined;
    const failoverPolicy = dom.newSwarmFailover?.value === "pause" ? "pause" : "auto";
    const useMock = Boolean(dom.newSwarmUseMock?.checked);
    const autoStart = Boolean(dom.newSwarmAutostart?.checked);
    const compactPacket = Boolean(dom.newSwarmCompactPacket?.checked);

    if (!title) {
      showToast("Please enter a swarm title.", "warn");
      dom.newSwarmTitle?.focus();
      return;
    }
    if (app.modalLineup.length === 0) {
      showToast("Add at least one worker to the lineup.", "warn");
      return;
    }

    const normalizedMembers = app.modalLineup.map((m) => {
      const provider = useMock ? "mock" : m.provider;
      const allowMcp =
        !useMock && supportsMcpProfiles(provider) && Array.isArray(m.allow_mcp) && m.allow_mcp.length > 0
          ? [...m.allow_mcp]
          : undefined;
      return {
        name: m.name.trim(),
        tier: useMock ? "sim" : (m.tier || undefined),
        provider,
        model: useMock ? "mock-sim-1" : m.model,
        effort: m.effort || "",
        role: m.role.trim() || "worker",
        mode: isBakeoff ? "write" : (m.mode === "read" ? "read" : "write"),
        isolation: isBakeoff ? "worktree" : (m.isolation === "worktree" ? "worktree" : "inherit"),
        brief: m.brief.trim(),
        ...(allowMcp ? { allow_mcp: allowMcp } : {}),
      };
    });

    let endpoint = "./api/swarms";
    let payload;
    if (isBakeoff) {
      endpoint = "./api/bakeoffs";
      const checkCommand = dom.newSwarmCheckCmd?.value.trim() || "";
      const advCommand = dom.newSwarmAdvCmd?.value.trim() || "";
      if (!checkCommand && !advCommand) {
        showToast("Bake-Off requires a Check Command or Adversarial Command so a passing winner can be verified and applied.", "warn", 5500);
        dom.newSwarmCheckCmd?.focus();
        return;
      }
      const frozenPaths = parseFrozenPathsInput(dom.newSwarmFrozenPaths?.value || "");
      const timeoutRaw = Number(dom.newSwarmEvidenceTimeout?.value);
      const timeoutMs =
        Number.isInteger(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 600000
          ? timeoutRaw
          : undefined;
      const initialBrief = dom.newSwarmInitialBrief?.value.trim() || "";

      payload = {
        title,
        goal: { title, line: goalLine || title },
        members: normalizedMembers,
        max_rounds: maxRounds,
        max_concurrent: maxConcurrent,
        failover_policy: failoverPolicy,
        compact_packets: compactPacket,
        auto_start: autoStart,
        useMock,
        ...(cwd ? { cwd } : {}),
        ...(budgetTokens ? { budget_tokens: budgetTokens } : {}),
        ...(initialBrief ? { initial_brief: initialBrief } : {}),
        ...(checkCommand ? { check_command: checkCommand } : {}),
        ...(advCommand ? { adversarial_command: advCommand } : {}),
        ...(frozenPaths.length > 0 ? { frozen_test_paths: frozenPaths } : {}),
        ...(timeoutMs ? { timeout_ms: timeoutMs } : {}),
      };
    } else {
      payload = {
        title,
        goal: { title, line: goalLine || title },
        task: goalLine || title,
        pattern: app.selectedPatternId || "custom",
        max_rounds: maxRounds,
        max_concurrent: maxConcurrent,
        failover_policy: failoverPolicy,
        useMock,
        auto_start: autoStart,
        compact_packets: compactPacket,
        members: normalizedMembers,
        ...(isSealed ? { sealed: true } : {}),
        ...(budgetTokens ? { budget_tokens: budgetTokens } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }

    dom.modalLaunchBtn.disabled = true;
    try {
      const res = await apiFetch(endpoint, { method: "POST", body: payload });
      const swarm = res?.swarm;
      closeNewSwarmModal();
      dom.newSwarmForm.reset();
      app.modalLineup = [];
      app.launchDrafts.clear();
      app.launchSubstitutions = [];
      showToast(
        `Launched ${isBakeoff ? "Bake-Off " : isSealed ? "Sealed " : ""}"${swarm?.title || title}"`,
        "ok",
      );
      await refreshSwarmList();
      if (swarm?.id) {
        await selectSwarm(swarm.id);
      }
    } catch (err) {
      showToast(`Failed to launch ${isBakeoff ? "Bake-Off" : "swarm"}: ${err.message}`, "error");
    } finally {
      dom.modalLaunchBtn.disabled = false;
    }
  }

  // --------------------------------------------------------------------------
  // Event Binding
  // --------------------------------------------------------------------------
  function bindEvents() {
    // Theme toggle
    dom.btnTheme?.addEventListener("click", toggleTheme);

    // Swarm switcher
    dom.swarmSelect?.addEventListener("change", () => {
      const id = dom.swarmSelect.value;
      if (id && id !== app.activeSwarmId) {
        void selectSwarm(id);
      }
    });

    dom.swarmSwitcher.addEventListener("toggle", () => {
      if (dom.swarmSwitcher.open) {
        dom.chromeMore.open = false;
        renderSwarmPicker();
        dom.swarmSearch.focus();
      } else void commitTitleEdit(false);
    });
    dom.chromeMore.addEventListener("toggle", () => {
      if (dom.chromeMore.open) dom.swarmSwitcher.open = false;
    });
    dom.swarmSearch.addEventListener("input", renderSwarmPicker);
    dom.swarmStatusFilter.addEventListener("change", renderSwarmPicker);
    dom.swarmPickerList.addEventListener("click", (ev) => {
      const choice = ev.target.closest("[data-swarm-id]");
      if (!choice) return;
      dom.swarmSwitcher.open = false;
      $("swarm-switcher-trigger").focus();
      if (choice.dataset.swarmId !== app.activeSwarmId) void selectSwarm(choice.dataset.swarmId);
    });
    document.addEventListener("click", (ev) => {
      for (const disclosure of [dom.swarmSwitcher, dom.chromeMore]) {
        if (disclosure.open && !disclosure.contains(ev.target)) disclosure.open = false;
      }
    });

    dom.swarmTitleBtn?.addEventListener("click", beginTitleEdit);
    $("swarm-rename-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      void commitTitleEdit(true);
      dom.swarmTitleBtn.focus();
    });
    $("swarm-rename-cancel").addEventListener("click", () => {
      void commitTitleEdit(false);
      dom.swarmTitleBtn.focus();
    });

    // Topbar actions
    for (const button of [dom.btnPauseResume, dom.btnMobilePause]) {
      button.addEventListener("click", () => void runControlAction(button.dataset.action));
    }
    for (const button of [dom.btnDensity, dom.btnDensityMenu]) {
      button.addEventListener("click", () => setAdvancedMode(!app.advanced));
    }
    $("btn-inspector").addEventListener("click", () => {
      if (isBlindModeActive()) return;
      switchTab("raw", true);
    });
    $("btn-copy-debug").addEventListener("click", () => void exportDebug(false));
    $("btn-download-logs").addEventListener("click", () => void exportDebug(true));
    dom.chromeMore.addEventListener("click", (ev) => {
      if (!ev.target.closest("button")) return;
      dom.chromeMore.open = false;
      if (!app.providersDrawerOpen && document.activeElement?.closest("#chrome-more")) $("chrome-more-trigger").focus();
    });
    dom.btnRunDemo?.addEventListener("click", () => void runDemoSwarm());
    dom.emptyBtnDemo?.addEventListener("click", () => void runDemoSwarm());
    dom.btnNewSwarm?.addEventListener("click", openNewSwarmModal);
    dom.emptyBtnNew?.addEventListener("click", openNewSwarmModal);

    // Tabs + ARIA Arrow/Home/End keyboard navigation
    dom.tablist?.addEventListener("click", (ev) => {
      const btn = ev.target.closest('[role="tab"]');
      if (btn?.dataset.tab) switchTab(btn.dataset.tab, false);
    });
    dom.tablist?.addEventListener("keydown", (ev) => {
      const visibleTabs = dom.tabButtons.filter((btn) => !btn.hidden).map((btn) => btn.dataset.tab);
      const idx = visibleTabs.indexOf(app.activeTab);
      if (idx === -1) return;
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (idx + 1) % visibleTabs.length;
      else if (ev.key === "ArrowLeft")
        nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = visibleTabs.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        switchTab(visibleTabs[nextIdx], true);
      }
    });

    // Sticky provider alert banner actions (copy reconnect command, dismiss alert)
    dom.providerAlertBanner?.addEventListener("click", async (ev) => {
      const copyBtn = ev.target.closest("[data-copy-cmd]");
      if (copyBtn) {
        const cmd = copyBtn.dataset.copyCmd || "";
        try {
          await navigator.clipboard.writeText(cmd);
          showToast(`Copied "${cmd}" to clipboard.`, "ok");
        } catch {
          showToast(`Run in terminal: ${cmd}`, "info", 6000);
        }
        return;
      }
      const ackAllBtn = ev.target.closest("[data-ack-all]");
      if (ackAllBtn) {
        const activeId = app.snapshot?.state?.id || null;
        const swarmIds = new Set();
        for (const a of app.snapshot?.state?.alerts || []) {
          if (!a.acknowledged && activeId) swarmIds.add(activeId);
        }
        for (const a of app.globalAlerts || []) {
          if (!a.acknowledged && a.swarm_id) swarmIds.add(a.swarm_id);
        }
        if (swarmIds.size === 0) return;
        ackAllBtn.disabled = true;
        try {
          for (const sid of swarmIds) {
            const res = await apiFetch(
              `./api/swarms/${encodeURIComponent(sid)}/control`,
              { method: "POST", body: { action: "ack_alert" } },
            );
            if (res?.state && app.snapshot?.state?.id === sid) {
              app.snapshot.state = res.state;
            }
          }
          app.globalAlerts = [];
          renderProviderAlertBanner();
          renderOverview();
          await refreshSwarmList();
        } catch (err) {
          showToast(`Failed to dismiss alerts: ${err.message}`, "error");
        } finally {
          ackAllBtn.disabled = false;
        }
        return;
      }
      const ackBtn = ev.target.closest("[data-ack-alert]");
      if (ackBtn) {
        const alertId = ackBtn.dataset.ackAlert || null;
        const swarmId = ackBtn.dataset.ackSwarm || app.activeSwarmId;
        if (!swarmId) return;
        ackBtn.disabled = true;
        try {
          const res = await apiFetch(
            `./api/swarms/${encodeURIComponent(swarmId)}/control`,
            { method: "POST", body: { action: "ack_alert", alert_id: alertId } },
          );
          if (res?.state && app.snapshot?.state?.id === swarmId) {
            app.snapshot.state = res.state;
          }
          app.globalAlerts = (app.globalAlerts || []).filter(
            (a) => !(a.swarm_id === swarmId && (!alertId || a.id === alertId)),
          );
          renderProviderAlertBanner();
          renderOverview();
          await refreshSwarmList();
        } catch (err) {
          showToast(`Failed to dismiss alert: ${err.message}`, "error");
        } finally {
          ackBtn.disabled = false;
        }
      }
    });

    // Global delegated clicks inside main content (nav tabs, #seq jumps, control, reveal, blind, bakeoff, GC)
    $("main-content")?.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-reply-in-board]")) {
        switchTab("board");
        dom.boardComposerInput.focus();
        return;
      }
      const navBtn = ev.target.closest("[data-nav-tab]");
      if (navBtn) {
        switchTab(navBtn.dataset.navTab);
        return;
      }
      const ctrlBtn = ev.target.closest("[data-control-action]");
      if (ctrlBtn) {
        void runControlAction(ctrlBtn.dataset.controlAction);
        return;
      }
      const seqBtn = ev.target.closest("[data-jump-seq]");
      if (seqBtn) {
        jumpToSeq(seqBtn.dataset.jumpSeq);
        return;
      }
      if (ev.target.closest("[data-toggle-blind]")) {
        toggleBlindMode();
        return;
      }
      if (ev.target.closest("[data-request-reveal]")) {
        app.pendingReveal = true;
        if (app.activeTab !== "overview") switchTab("overview");
        renderOverview();
        return;
      }
      if (ev.target.closest("[data-cancel-reveal]")) {
        app.pendingReveal = false;
        renderOverview();
        return;
      }
      if (ev.target.closest("[data-confirm-reveal]")) {
        void revealActiveSwarm();
        return;
      }
      if (ev.target.closest("[data-retry-stall]")) {
        void retryStalledQueue();
        return;
      }
      if (ev.target.closest("[data-refresh-bakeoff]")) {
        if (app.activeSwarmId) {
          void fetchBakeoffReport(
            app.activeSwarmId,
            isBlindModeActive(app.snapshot?.state),
            true,
          );
        }
        return;
      }
      if (ev.target.closest("[data-evaluate-bakeoff]")) {
        void handleEvaluateBakeoff();
        return;
      }
      const diffBtn = ev.target.closest("[data-toggle-diff]");
      if (diffBtn) {
        const key = diffBtn.dataset.toggleDiff;
        if (app.bakeoffExpandedDiffs.has(key)) app.bakeoffExpandedDiffs.delete(key);
        else app.bakeoffExpandedDiffs.add(key);
        renderBakeoffPanel();
        return;
      }
      const applyBtn = ev.target.closest("[data-apply-candidate]");
      if (applyBtn) {
        void handleApplyBakeoffCandidate(applyBtn.dataset.applyCandidate);
        return;
      }
      const confirmApply = ev.target.closest("[data-confirm-apply]");
      if (confirmApply) {
        void handleApplyBakeoffCandidate(confirmApply.dataset.confirmApply, true);
        return;
      }
      if (ev.target.closest("[data-cancel-apply]")) {
        const key = app.pendingApplyKey?.candidate;
        app.pendingApplyKey = null;
        renderBakeoffPanel();
        if (key) dom.overviewBakeoff.querySelector(`[data-apply-candidate="${CSS.escape(key)}"]`)?.focus();
        return;
      }
      if (ev.target.closest("[data-open-gc]")) {
        switchTab("members");
        app.gcDrawerOpen = true;
        if (dom.gcDrawer) dom.gcDrawer.hidden = false;
        dom.btnToggleGc?.setAttribute("aria-expanded", "true");
        dom.gcDrawer?.scrollIntoView?.({ behavior: scrollBehavior(), block: "nearest" });
      }
    });

    // Board controls
    dom.boardSearch?.addEventListener("input", () => {
      app.boardSearch = dom.boardSearch.value;
      renderBoard(false);
    });
    dom.boardFilterToggle?.addEventListener("click", () => {
      app.boardFiltersOpen = !app.boardFiltersOpen;
      dom.boardFilterPanel.hidden = !app.boardFiltersOpen;
      dom.boardFilterToggle.setAttribute(
        "aria-expanded",
        app.boardFiltersOpen ? "true" : "false",
      );
    });
    dom.boardChannelSelect?.addEventListener("change", () => {
      app.boardChannel = boardChannels().find(({ label }) => label === dom.boardChannelSelect.value)?.channel ?? "";
      renderBoard();
    });
    dom.boardMemberFilters?.addEventListener("click", (ev) => {
      const chip = ev.target.closest("[data-filter-member]");
      if (!chip) return;
      const display = chip.dataset.filterMember;
      const name = isBlindModeActive() ? buildBlindIdentityMap(app.snapshot.state).toReal.get(display) ?? display : display;
      if (app.boardMemberFilters.has(name)) app.boardMemberFilters.delete(name);
      else app.boardMemberFilters.add(name);
      renderBoard();
    });
    dom.boardClearFilters?.addEventListener("click", () => {
      clearBoardFilters();
      renderBoard();
    });
    dom.boardBlindBtn?.addEventListener("click", () => {
      toggleBlindMode();
    });
    dom.boardRevealBtn?.addEventListener("click", () => {
      app.pendingReveal = true;
      switchTab("overview");
      renderOverview();
    });
    dom.boardFeed?.addEventListener("scroll", () => {
      app.followLatest = isFeedNearBottom();
      if (app.followLatest) app.unseenCount = 0;
      updateJumpLatestPill();
    }, { passive: true });
    dom.btnJumpLatest?.addEventListener("click", () => {
      app.followLatest = true;
      scrollBoardToBottom(true);
    });
    dom.boardFeed?.addEventListener("click", async (ev) => {
      const copy = ev.target.closest("[data-copy-code]");
      if (copy) {
        try {
          await navigator.clipboard.writeText(copy.closest(".code-frame").querySelector("code").textContent);
          showToast("Code copied.", "ok");
        } catch {
          showToast("Clipboard copy blocked by browser.", "warn");
        }
        return;
      }
      const citeBtn = ev.target.closest("[data-cite-seq]");
      if (citeBtn) {
        const seq = citeBtn.dataset.citeSeq;
        if (seq) {
          insertComposerText(`#${seq} `);
          const item = document.getElementById(`msg-seq-${seq}`);
          if (item) {
            item.classList.remove("flash-highlight");
            void item.offsetWidth;
            item.classList.add("flash-highlight");
          }
        }
        return;
      }
      const expBtn = ev.target.closest("[data-toggle-expand]");
      if (expBtn) {
        const seq = Number(expBtn.dataset.toggleExpand);
        if (app.expandedSeqs.has(seq)) app.expandedSeqs.delete(seq);
        else app.expandedSeqs.add(seq);
        renderBoard();
        dom.boardFeed.querySelector(`[data-toggle-expand="${seq}"]`)?.focus({ preventScroll: true });
      }
    });

    // Board composer
    dom.boardTargetChannel.addEventListener("change", () => {
      rememberDraft();
      app.sendChannel = boardChannels().find(({ label }) => label === dom.boardTargetChannel.value)?.channel ?? "main";
      app.sendChannelBySwarm.set(app.activeSwarmId, app.sendChannel);
      showDraft();
    });
    $("board-mention-trigger").addEventListener("click", () => {
      if (dom.mentionSuggestions.hidden) {
        insertComposerText("@");
        showMentionSuggestions();
      } else {
        dom.mentionSuggestions.hidden = true;
        dom.boardComposerInput.focus();
      }
    });
    dom.mentionSuggestions.addEventListener("click", (ev) => {
      const option = ev.target.closest("[data-mention-value]");
      if (!option) return;
      insertComposerText(`@${option.dataset.mentionValue} `, Number(option.dataset.mentionStart));
      dom.mentionSuggestions.hidden = true;
    });
    dom.boardComposerInput.addEventListener("input", () => {
      rememberDraft();
      showMentionSuggestions();
    });
    dom.boardComposerSend.addEventListener("click", () => void sendBoardMessage());
    dom.boardComposerInput.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void sendBoardMessage();
      } else if (ev.key === "ArrowDown" && !dom.mentionSuggestions.hidden) {
        ev.preventDefault();
        dom.mentionSuggestions.querySelector("button")?.focus();
      }
    });
    if (!window.matchMedia("(hover: none)").matches) {
      dom.boardFeed.addEventListener("mouseover", (ev) => {
        const button = ev.target.closest("[data-jump-seq]");
        if (button) setCitationPreview(button);
      });
    }
    dom.boardFeed.addEventListener("focusin", (ev) => {
      const button = ev.target.closest("[data-jump-seq]");
      if (button) setCitationPreview(button);
    });

    // Members tab & GC controls
    dom.toggleShowKilled?.addEventListener("change", () => {
      app.showKilled = Boolean(dom.toggleShowKilled.checked);
      renderMembers();
    });
    dom.btnToggleGc?.addEventListener("click", () => {
      app.gcDrawerOpen = !app.gcDrawerOpen;
      if (dom.gcDrawer) dom.gcDrawer.hidden = !app.gcDrawerOpen;
      dom.btnToggleGc.setAttribute("aria-expanded", app.gcDrawerOpen ? "true" : "false");
    });
    dom.btnCloseGc?.addEventListener("click", () => {
      app.gcDrawerOpen = false;
      if (dom.gcDrawer) dom.gcDrawer.hidden = true;
      dom.btnToggleGc?.setAttribute("aria-expanded", "false");
    });
    dom.btnRunGc?.addEventListener("click", () => void handleRunGc());

    dom.btnToggleAddMember?.addEventListener("click", () => {
      app.addDrawerOpen = !app.addDrawerOpen;
      dom.addMemberDrawer.hidden = !app.addDrawerOpen;
      dom.btnToggleAddMember.setAttribute(
        "aria-expanded",
        app.addDrawerOpen ? "true" : "false",
      );
      if (app.addDrawerOpen) {
        syncAddMemberGuardrails();
        dom.addMemberName?.focus();
      }
    });
    dom.btnCloseAddMember?.addEventListener("click", () => {
      app.addDrawerOpen = false;
      dom.addMemberDrawer.hidden = true;
      dom.btnToggleAddMember.setAttribute("aria-expanded", "false");
    });
    dom.addMemberRoute?.addEventListener("change", syncAddMemberGuardrails);
    dom.addMemberMode?.addEventListener("change", syncAddMemberGuardrails);
    dom.addMemberMcpList?.addEventListener("change", (ev) => {
      const cb = ev.target.closest("[data-add-mcp-profile]");
      if (!cb) return;
      if (cb.checked) app.addMemberAllowMcp.add(cb.value);
      else app.addMemberAllowMcp.delete(cb.value);
    });
    dom.addMemberDrawer?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!app.activeSwarmId) return;
      const name = dom.addMemberName.value.trim();
      let route = {};
      try {
        route = JSON.parse(dom.addMemberRoute.value || "{}");
      } catch {
        route = {};
      }
      const allowMcp =
        supportsMcpProfiles(route.provider) && app.addMemberAllowMcp.size > 0
          ? [...app.addMemberAllowMcp]
          : undefined;
      dom.btnSubmitAddMember.disabled = true;
      try {
        await apiFetch(
          `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/members`,
          {
            method: "POST",
            body: {
              name,
              provider: route.provider,
              model: route.model,
              effort: route.effort || "",
              tier: route.tier || "",
              role: dom.addMemberRole.value.trim() || "worker",
              mode: dom.addMemberMode.value || "write",
              isolation: dom.addMemberIsolation.value || "inherit",
              brief: dom.addMemberBrief.value.trim(),
              wake: Boolean(dom.addMemberWake.checked),
              ...(allowMcp ? { allow_mcp: allowMcp } : {}),
            },
          },
        );
        dom.addMemberName.value = "";
        dom.addMemberBrief.value = "";
        app.addMemberAllowMcp.clear();
        app.addDrawerOpen = false;
        dom.addMemberDrawer.hidden = true;
        dom.btnToggleAddMember.setAttribute("aria-expanded", "false");
        showToast(`Added worker @${name}.`, "ok");
      } catch (err) {
        showToast(`Failed to add member: ${err.message}`, "error");
      } finally {
        dom.btnSubmitAddMember.disabled = false;
      }
    });

    // Members card delegated events (switch model, stop, kill, toggle activity log)
    dom.membersGrid?.addEventListener("change", async (ev) => {
      const sel = ev.target.closest("[data-switch-member]");
      if (!sel || !app.activeSwarmId) return;
      const memberName = sel.dataset.switchMember;
      let route;
      try {
        route = JSON.parse(sel.value);
      } catch {
        return;
      }
      sel.disabled = true;
      try {
        await apiFetch(
          `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/members/${encodeURIComponent(memberName)}`,
          {
            method: "PATCH",
            body: {
              action: "switch_model",
              provider: route.provider,
              model: route.model,
              effort: route.effort || "",
              tier: route.tier || "",
            },
          },
        );
        showToast(`Switched @${memberName} to ${route.model}.`, "ok");
      } catch (err) {
        showToast(`Failed to switch model: ${err.message}`, "error");
        renderMembers();
      } finally {
        sel.disabled = false;
        sel.blur();
        renderMembers();
      }
    });

    dom.membersGrid?.addEventListener("click", async (ev) => {
      const retryBtn = ev.target.closest("[data-retry-member]");
      if (retryBtn && app.activeSwarmId) {
        const name = retryBtn.dataset.retryMember;
        retryBtn.disabled = true;
        try {
          await apiFetch(
            `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/members/${encodeURIComponent(name)}`,
            { method: "PATCH", body: { action: "retry" } },
          );
          showToast(`Retrying @${name}...`, "ok");
        } catch (err) {
          showToast(`Failed to retry @${name}: ${err.message}`, "error");
        } finally {
          retryBtn.disabled = false;
        }
        return;
      }

      const stopBtn = ev.target.closest("[data-stop-member]");
      if (stopBtn && app.activeSwarmId) {
        const name = stopBtn.dataset.stopMember;
        stopBtn.disabled = true;
        try {
          await apiFetch(
            `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/members/${encodeURIComponent(name)}`,
            { method: "PATCH", body: { action: "stop" } },
          );
          showToast(`Stopped @${name}.`, "info");
        } catch (err) {
          showToast(`Failed to stop @${name}: ${err.message}`, "error");
        } finally {
          stopBtn.disabled = false;
        }
        return;
      }

      const killBtn = ev.target.closest("[data-kill-member]");
      const cancel = ev.target.closest("[data-cancel-remove]");
      if (killBtn || cancel) {
        app.pendingRemoval = killBtn?.dataset.killMember ?? null;
        renderMembers();
        const name = CSS.escape(killBtn?.dataset.killMember || cancel.dataset.cancelRemove);
        dom.membersGrid.querySelector(killBtn ? `[data-cancel-remove="${name}"]` : `[data-kill-member="${name}"]`)?.focus();
        return;
      }
      const confirm = ev.target.closest("[data-confirm-remove]");
      if (confirm && app.activeSwarmId && !isBlindModeActive() && app.pendingRemoval === confirm.dataset.confirmRemove) {
        const name = confirm.dataset.confirmRemove;
        const targetId = app.activeSwarmId;
        confirm.disabled = true;
        try {
          await apiFetch(
            `./api/swarms/${encodeURIComponent(targetId)}/members/${encodeURIComponent(name)}`,
            { method: "PATCH", body: { action: "kill" } },
          );
          if (app.activeSwarmId === targetId) {
            app.pendingRemoval = null;
            showToast("Worker removed from swarm.", "info");
            renderMembers();
          }
        } catch (err) {
          if (app.activeSwarmId === targetId && !isBlindModeActive()) showToast(`Could not remove worker: ${err.message}`, "error");
        } finally {
          confirm.disabled = false;
        }
      }
    });

    // Raw & Telemetry subtabs + refresh/copy
    dom.rawSubtabs?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-raw-file]");
      if (!btn) return;
      app.rawFile = btn.dataset.rawFile;
      for (const b of dom.rawSubtabs.querySelectorAll("[data-raw-file]")) {
        b.setAttribute(
          "aria-selected",
          b.dataset.rawFile === app.rawFile ? "true" : "false",
        );
      }
      renderRawCodeView();
    });
    dom.btnRawRefresh?.addEventListener("click", () => void fetchRawData(true));
    dom.btnRawCopy?.addEventListener("click", async () => {
      if (isBlindModeActive()) return;
      const txt = dom.rawCodeView?.textContent || "";
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        const orig = dom.btnRawCopy.textContent;
        dom.btnRawCopy.textContent = "Copied!";
        setTimeout(() => {
          dom.btnRawCopy.textContent = orig;
        }, 1600);
      } catch {
        showToast("Clipboard copy blocked by browser.", "warn");
      }
    });

    // New Swarm Modal events
    dom.modalCloseBtn?.addEventListener("click", closeNewSwarmModal);
    dom.modalCancelBtn?.addEventListener("click", closeNewSwarmModal);
    dom.modal?.addEventListener("click", (ev) => {
      if (ev.target === dom.modal) closeNewSwarmModal();
    });
    dom.launchModeTabs?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-launch-mode]");
      if (btn) setLaunchMode(btn.dataset.launchMode);
    });

    dom.presetGrid?.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-preset-id]");
      if (card) selectModalPreset(card.dataset.presetId);
    });
    dom.btnAutoRecommend?.addEventListener("click", () => void handleAutoRecommend());

    dom.btnAddLineupRow?.addEventListener("click", () => {
      const isBakeoff = app.launchMode === "bakeoff";
      const fallback = isBakeoff
        ? getFirstBakeoffEligibleRoute()
        : app.meta.catalog?.[0] || {
            provider: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            tier: "sol-high",
          };
      const next = {
        name: isBakeoff ? `contestant-${app.modalLineup.length + 1}` : `worker-${app.modalLineup.length + 1}`,
        provider: fallback.provider,
        model: fallback.model,
        effort: fallback.effort || "",
        tier: fallback.tier || "",
        role: isBakeoff ? "contestant" : "worker",
        mode: "write",
        isolation: isBakeoff ? "worktree" : "inherit",
        brief: "",
        allow_mcp: [],
      };
      enforceLineupEntryGuardrails(next, { isBakeoff });
      app.modalLineup.push(next);
      renderModalLineup();
    });

    dom.lineupList?.addEventListener("input", (ev) => {
      const row = ev.target.closest("[data-lineup-idx]");
      if (!row) return;
      const idx = Number(row.dataset.lineupIdx);
      const entry = app.modalLineup[idx];
      if (!entry) return;
      const field = ev.target.dataset.field;
      if (field === "name" || field === "role" || field === "brief") {
        entry[field] = ev.target.value;
      }
    });

    dom.lineupList?.addEventListener("change", (ev) => {
      const mcpBox = ev.target.closest("[data-lineup-mcp-idx]");
      if (mcpBox) {
        const idx = Number(mcpBox.dataset.lineupMcpIdx);
        const entry = app.modalLineup[idx];
        if (!entry) return;
        const set = new Set(Array.isArray(entry.allow_mcp) ? entry.allow_mcp : []);
        if (mcpBox.checked) set.add(mcpBox.value);
        else set.delete(mcpBox.value);
        entry.allow_mcp = [...set];
        return;
      }
      const row = ev.target.closest("[data-lineup-idx]");
      if (!row) return;
      const idx = Number(row.dataset.lineupIdx);
      const entry = app.modalLineup[idx];
      if (!entry) return;
      const field = ev.target.dataset.field;
      if (field === "mode" || field === "isolation") {
        entry[field] = ev.target.value;
        enforceLineupEntryGuardrails(entry, { isBakeoff: app.launchMode === "bakeoff" });
        renderModalLineup();
      } else if (field === "route") {
        try {
          const parsed = JSON.parse(ev.target.value);
          entry.provider = parsed.provider;
          entry.model = parsed.model;
          entry.effort = parsed.effort || "";
          entry.tier = parsed.tier || "";
          enforceLineupEntryGuardrails(entry, { isBakeoff: app.launchMode === "bakeoff" });
          renderModalLineup();
        } catch {
          // ignore
        }
      }
    });

    dom.lineupList?.addEventListener("click", (ev) => {
      const rm = ev.target.closest("[data-remove-lineup]");
      if (!rm) return;
      const idx = Number(rm.dataset.removeLineup);
      app.modalLineup.splice(idx, 1);
      renderModalLineup();
    });

    dom.newSwarmForm?.addEventListener("submit", (ev) => void handleLaunchSwarm(ev));
    dom.newSwarmForm.addEventListener("input", launchSummary);
    dom.newSwarmForm.addEventListener("change", launchSummary);
    dom.newSwarmForm.addEventListener("invalid", (ev) => {
      if (ev.target.closest("#new-swarm-advanced")) $("new-swarm-advanced").open = true;
    }, true);

    // Providers Management Drawer events
    dom.btnProviders?.addEventListener("click", openProvidersDrawer);
    dom.emptyBtnProviders?.addEventListener("click", openProvidersDrawer);
    dom.providersDrawerClose?.addEventListener("click", closeProvidersDrawer);
    dom.btnProvidersRefresh?.addEventListener("click", () => void loadProviders(true));
    dom.providersDrawer?.addEventListener("click", (ev) => {
      if (ev.target === dom.providersDrawer) closeProvidersDrawer();
    });
    document.addEventListener("keydown", (ev) => {
      const dialog = app.modalOpen ? dom.modal : app.providersDrawerOpen ? dom.providersDrawer : null;
      if (dialog) keepFocusInDialog(ev, dialog);
      if (!dialog && ev.altKey && ev.code === "KeyD") {
        ev.preventDefault();
        setAdvancedMode(!app.advanced);
      }
      if (ev.key !== "Escape" || ev.defaultPrevented) return;
      if (app.modalOpen) closeNewSwarmModal();
      else if (app.providersDrawerOpen) closeProvidersDrawer();
      else if (!$("swarm-rename-form").hidden) {
        void commitTitleEdit(false);
        dom.swarmTitleBtn.focus();
      } else if (dom.swarmSwitcher.open || dom.chromeMore.open) {
        const disclosure = dom.swarmSwitcher.open ? dom.swarmSwitcher : dom.chromeMore;
        disclosure.open = false;
        disclosure.querySelector("summary").focus();
      } else if (!dom.mentionSuggestions.hidden) {
        dom.mentionSuggestions.hidden = true;
        dom.boardComposerInput.focus();
      } else {
        const menu = document.activeElement?.closest("details.row-menu[open]");
        if (menu) {
          menu.open = false;
          menu.querySelector("summary").focus();
        }
      }
    });

    dom.providerPresets?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-provider-preset]");
      if (btn) applyProviderPreset(btn.dataset.providerPreset);
    });

    dom.providerTypeTabs?.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-provider-type]");
      if (btn) setProviderFormType(btn.dataset.providerType);
    });

    dom.btnProviderFormReset?.addEventListener("click", resetProviderForm);
    dom.providerForm?.addEventListener("submit", (ev) => void handleSaveProvider(ev));

    dom.providersList?.addEventListener("click", (ev) => {
      const testBtn = ev.target.closest("[data-test-provider]");
      if (testBtn) {
        void handleTestProvider(testBtn.dataset.testProvider);
        return;
      }
      const editBtn = ev.target.closest("[data-edit-provider]");
      if (editBtn) {
        beginEditProvider(editBtn.dataset.editProvider);
        return;
      }
      const delBtn = ev.target.closest("[data-delete-provider]");
      if (delBtn) {
        void handleDeleteProvider(delBtn.dataset.deleteProvider, delBtn);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Providers Management Drawer (GET / PUT / DELETE /api/providers)
  // --------------------------------------------------------------------------
  function updateProvidersBadge() {
    if (!dom.providersCountBadge) return;
    const count = Number(Boolean(app.providersConfigError)) + (app.configuredProviders || []).filter((entry) =>
      app.providerTestResults.get(entry.id)?.ok === false || app.meta.providers?.[entry.id]?.available === false).length;
    dom.providersCountBadge.hidden = count === 0;
    dom.providersCountBadge.textContent = String(count);
  }

  function applyProvidersPayload(data) {
    if (!data || typeof data !== "object") return;
    if (data.providers && typeof data.providers === "object") {
      app.meta.providers = data.providers;
    }
    if (Array.isArray(data.catalog)) {
      app.meta.catalog = data.catalog;
    }
    if (Array.isArray(data.worker_mcp_profiles)) {
      app.meta.worker_mcp_profiles = data.worker_mcp_profiles;
    }
    app.configuredProviders = normalizeConfiguredList(data.configured);
    app.providersConfigError = data.config_error ? String(data.config_error) : null;

    updateProvidersBadge();
    renderEmptyProviders();
    populateAddMemberRoutes();
    renderMembers();
    if (app.modalOpen) renderModalLineup();
    if (app.providersDrawerOpen) renderProvidersDrawer();
  }

  async function loadProviders(showSuccessToast = false) {
    if (dom.btnProvidersRefresh) dom.btnProvidersRefresh.disabled = true;
    try {
      const data = await apiFetch("./api/providers");
      applyProvidersPayload(data);
      if (showSuccessToast) showToast("Provider registry refreshed.", "ok");
    } catch (err) {
      // Gracefully fall back if connected to an older daemon without /api/providers
      if (showSuccessToast) {
        showToast(`Failed to refresh providers: ${err.message}`, "error");
      }
    } finally {
      if (dom.btnProvidersRefresh) dom.btnProvidersRefresh.disabled = false;
    }
  }

  function openProvidersDrawer() {
    if (app.providersDrawerOpen || app.modalOpen || isBlindModeActive()) return;
    const opener = document.activeElement;
    app.lastFocusBeforeDrawer = opener?.closest("#chrome-more") ? $("chrome-more-trigger") : opener;
    app.providersDrawerOpen = true;
    dom.providersDrawer.hidden = false;
    $("app").inert = true;
    renderProvidersDrawer();
    void loadProviders(false);
    requestAnimationFrame(() => dom.providersDrawerClose?.focus());
  }

  function closeProvidersDrawer() {
    if (!dom.providersDrawer) return;
    app.providersDrawerOpen = false;
    dom.providersDrawer.hidden = true;
    $("app").inert = false;
    if (
      app.lastFocusBeforeDrawer &&
      typeof app.lastFocusBeforeDrawer.focus === "function"
    ) {
      app.lastFocusBeforeDrawer.focus();
    }
  }

  function setProviderFormError(msg) {
    if (!dom.providerFormError) return;
    if (!msg) {
      dom.providerFormError.hidden = true;
      dom.providerFormError.textContent = "";
    } else {
      dom.providerFormError.hidden = false;
      dom.providerFormError.textContent = msg;
    }
  }

  function setProviderFormType(type) {
    const next = type === "cli" ? "cli" : "openai";
    app.providerFormType = next;
    if (dom.providerTypeTabs) {
      for (const btn of dom.providerTypeTabs.querySelectorAll("[data-provider-type]")) {
        btn.setAttribute(
          "aria-selected",
          btn.dataset.providerType === next ? "true" : "false",
        );
      }
    }
    if (dom.provOpenaiFields) dom.provOpenaiFields.hidden = next !== "openai";
    if (dom.provCliFields) dom.provCliFields.hidden = next !== "cli";
    setProviderFormError("");
  }

  function resetProviderForm() {
    app.editingProviderId = null;
    if (dom.providerFormTitle) dom.providerFormTitle.textContent = "Add Custom Provider";
    if (dom.btnProviderFormReset) dom.btnProviderFormReset.hidden = true;
    if (dom.btnProviderSave) dom.btnProviderSave.textContent = "Save Provider";
    if (dom.provId) {
      dom.provId.value = "";
      dom.provId.readOnly = false;
    }
    if (dom.provLabel) dom.provLabel.value = "";
    if (dom.provModel) dom.provModel.value = "";
    if (dom.provBaseUrl) dom.provBaseUrl.value = "";
    if (dom.provApiKeyEnv) dom.provApiKeyEnv.value = "";
    if (dom.provCommand) dom.provCommand.value = "";
    if (dom.provArgs) dom.provArgs.value = "";
    if (dom.provMode) dom.provMode.value = "write";
    setProviderFormType("openai");
    setProviderFormError("");
    if (app.providersDrawerOpen) renderProvidersDrawer();
  }

  function applyProviderPreset(presetKey) {
    const preset = PROVIDER_PRESETS[presetKey];
    if (!preset) return;
    app.editingProviderId = null;
    if (dom.providerFormTitle) {
      dom.providerFormTitle.textContent = `Add Preset: ${preset.label}`;
    }
    if (dom.btnProviderFormReset) dom.btnProviderFormReset.hidden = false;
    if (dom.btnProviderSave) dom.btnProviderSave.textContent = "Save Provider";
    setProviderFormType(preset.type);
    if (dom.provId) {
      dom.provId.readOnly = false;
      dom.provId.value = preset.id;
    }
    if (dom.provLabel) dom.provLabel.value = preset.label;
    if (dom.provModel) dom.provModel.value = preset.model;
    if (preset.type === "openai") {
      if (dom.provBaseUrl) dom.provBaseUrl.value = preset.base_url || "";
      if (dom.provApiKeyEnv) dom.provApiKeyEnv.value = preset.api_key_env || "";
    } else {
      if (dom.provCommand) dom.provCommand.value = preset.command || "";
      if (dom.provArgs) dom.provArgs.value = formatCliArgsForInput(preset.args);
      if (dom.provMode) dom.provMode.value = preset.mode === "read" ? "read" : "write";
    }
    setProviderFormError("");
    dom.provId?.focus();
  }

  function beginEditProvider(id) {
    const entry = (app.configuredProviders || []).find((p) => p.id === id);
    if (!entry) return;
    $("provider-add").open = true;
    app.editingProviderId = entry.id;
    if (dom.providerFormTitle) {
      dom.providerFormTitle.textContent = `Edit Provider: ${entry.id}`;
    }
    if (dom.btnProviderFormReset) dom.btnProviderFormReset.hidden = false;
    if (dom.btnProviderSave) dom.btnProviderSave.textContent = "Update Provider";
    setProviderFormType(entry.type === "cli" ? "cli" : "openai");
    if (dom.provId) {
      dom.provId.value = entry.id;
      dom.provId.readOnly = true;
    }
    if (dom.provLabel) dom.provLabel.value = entry.label || "";
    if (dom.provModel) dom.provModel.value = entry.model || "";
    if (entry.type === "cli") {
      if (dom.provCommand) dom.provCommand.value = entry.command || "";
      if (dom.provArgs) dom.provArgs.value = formatCliArgsForInput(entry.args);
      if (dom.provMode) dom.provMode.value = entry.mode === "read" ? "read" : "write";
    } else {
      if (dom.provBaseUrl) dom.provBaseUrl.value = entry.base_url || "";
      if (dom.provApiKeyEnv) dom.provApiKeyEnv.value = entry.api_key_env || "";
    }
    setProviderFormError("");
    renderProvidersDrawer();
    dom.provLabel?.focus();
  }

  async function handleSaveProvider(ev) {
    ev.preventDefault();
    setProviderFormError("");

    const rawId = String(dom.provId?.value || "").trim().toLowerCase();
    const label = String(dom.provLabel?.value || "").trim();
    const model = String(dom.provModel?.value || "").trim();
    const type = app.providerFormType === "cli" ? "cli" : "openai";

    if (!rawId || !PROVIDER_ID_RE.test(rawId) || RESERVED_PROVIDER_IDS.has(rawId)) {
      setProviderFormError(
        "Provider ID must start with a lowercase letter, use only a-z, 0-9, or '-' (max 40 chars), and not reuse a built-in provider name.",
      );
      dom.provId?.focus();
      return;
    }
    if (!label) {
      setProviderFormError("Display label is required.");
      dom.provLabel?.focus();
      return;
    }
    if (!model) {
      setProviderFormError("Default model name is required.");
      dom.provModel?.focus();
      return;
    }

    let payload;
    if (type === "openai") {
      const baseUrl = String(dom.provBaseUrl?.value || "").trim();
      const apiKeyEnv = String(dom.provApiKeyEnv?.value || "").trim();
      if (!baseUrl) {
        setProviderFormError("Base URL is required for OpenAI-compatible API providers.");
        dom.provBaseUrl?.focus();
        return;
      }
      try {
        const parsed = new URL(baseUrl);
        if (parsed.username || parsed.password) {
          setProviderFormError("Base URL must not embed credentials.");
          dom.provBaseUrl?.focus();
          return;
        }
        if (parsed.search || parsed.hash) {
          setProviderFormError("Base URL must not include query strings or hash fragments.");
          dom.provBaseUrl?.focus();
          return;
        }
        const host = parsed.hostname.toLowerCase();
        const isLoopback = LOOPBACK_HOSTS.has(host);
        if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
          setProviderFormError(
            "Base URL must use https:// (or http:// only for localhost, 127.0.0.1, or [::1]).",
          );
          dom.provBaseUrl?.focus();
          return;
        }
      } catch {
        setProviderFormError(
          "Base URL must be a valid https:// URL (or loopback http://127.0.0.1 / localhost).",
        );
        dom.provBaseUrl?.focus();
        return;
      }
      if (apiKeyEnv) {
        const expectedEnv = expectedApiKeyEnv(rawId);
        if (
          SECRET_VALUE_HINT_RE.test(apiKeyEnv) ||
          !SAFE_API_KEY_ENV_RE.test(apiKeyEnv) ||
          apiKeyEnv !== expectedEnv
        ) {
          setProviderFormError(
            `API Key Env Var must be blank (for keyless local) or exact "${expectedEnv}" (deterministically bound to provider ID "${rawId}"). Never paste raw secrets.`,
          );
          dom.provApiKeyEnv?.focus();
          return;
        }
      }
      payload = {
        id: rawId,
        type: "openai",
        label,
        model,
        base_url: baseUrl,
        api_key_env: apiKeyEnv,
      };
    } else {
      const command = String(dom.provCommand?.value || "").trim();
      const args = parseCliArgsInput(dom.provArgs?.value || "");
      const mode = dom.provMode?.value === "read" ? "read" : "write";
      if (!command) {
        setProviderFormError("CLI command is required for custom CLI providers.");
        dom.provCommand?.focus();
        return;
      }
      payload = {
        id: rawId,
        type: "cli",
        label,
        model,
        command,
        args,
        mode,
      };
    }

    if (dom.btnProviderSave) dom.btnProviderSave.disabled = true;
    try {
      const updated = await apiFetch("./api/custom-providers", {
        method: "POST",
        body: payload,
      });
      app.providerTestResults.delete(rawId);
      applyProvidersPayload(updated);
      showToast(`Saved provider "${label}" (${rawId}).`, "ok");
      resetProviderForm();
    } catch (err) {
      setProviderFormError(err.message || "Failed to save provider.");
    } finally {
      if (dom.btnProviderSave) dom.btnProviderSave.disabled = false;
    }
  }

  async function handleTestProvider(id) {
    if (!id || app.testingProviderIds.has(id)) return;
    app.testingProviderIds.add(id);
    app.providerTestResults.delete(id);
    renderProvidersDrawer();
    try {
      const res = await apiFetch(
        `./api/custom-providers/${encodeURIComponent(id)}/test`,
        {
          method: "POST",
          body: {},
        },
      );
      const ok = Boolean(res?.ok);
      const message = String(
        res?.message || (ok ? "Connection verified." : "Connection check failed."),
      );
      app.providerTestResults.set(id, { ok, message });
      showToast(`${id}: ${message}`, ok ? "ok" : "error");
    } catch (err) {
      const message = err?.message || "Connection test failed.";
      app.providerTestResults.set(id, { ok: false, message });
      showToast(`${id}: ${message}`, "error");
    } finally {
      app.testingProviderIds.delete(id);
      renderProvidersDrawer();
    }
  }

  async function handleDeleteProvider(id, btnEl) {
    if (!id) return;
    if (!app.pendingProviderDeletes.has(id)) {
      const timer = setTimeout(() => {
        app.pendingProviderDeletes.delete(id);
        renderProvidersDrawer();
      }, 4000);
      app.pendingProviderDeletes.set(id, timer);
      renderProvidersDrawer();
      return;
    }
    clearTimeout(app.pendingProviderDeletes.get(id));
    app.pendingProviderDeletes.delete(id);
    if (btnEl) btnEl.disabled = true;
    try {
      const updated = await apiFetch(
        `./api/custom-providers/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
        },
      );
      app.providerTestResults.delete(id);
      if (app.editingProviderId === id) {
        resetProviderForm();
      }
      applyProvidersPayload(updated);
      showToast(`Removed provider "${id}".`, "info");
    } catch (err) {
      showToast(`Failed to remove provider: ${err.message}`, "error");
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  function renderProvidersDrawer() {
    const advanced = advancedDetails();
    dom.providersConfigError.hidden = !app.providersConfigError;
    dom.providersConfigError.textContent = app.providersConfigError
      ? (advanced ? app.providersConfigError : "Provider settings need attention.")
      : "";

    const probes = app.meta.providers || {};
    const custom = new Map(app.configuredProviders.map((entry) => [entry.id, entry]));
    const ids = [...new Set([...Object.keys(probes), ...custom.keys()])]
      .sort((a, b) => providerMeta(a).order - providerMeta(b).order || a.localeCompare(b));
    const routes = new Map();
    for (const { provider } of app.meta.catalog || []) {
      routes.set(provider, (routes.get(provider) || 0) + 1);
    }
    const ready = ids.filter((id) => id !== "mock" && probes[id]?.available && app.providerTestResults.get(id)?.ok !== false);
    $("providers-ready-count").textContent = `${ready.length} ready`;

    setHtml(dom.providersList, ids.map((id) => {
      const entry = custom.get(id);
      const probe = probes[id];
      const available = Boolean(probe?.available);
      const testing = app.testingProviderIds.has(id);
      const result = app.providerTestResults.get(id);
      const attention = result?.ok === false || Boolean(entry && !available);
      const status = attention ? "Needs attention" : available ? "Ready" : "Not detected";
      const statusClass = attention ? "pill-status-error" : available ? "pill-status-working" : "pill-status-waiting";
      const label = escapeHtml(entry?.label || providerMeta(id).label);
      const key = escapeHtml(id);
      const confirm = app.pendingProviderDeletes.has(id);
      const config = entry?.type === "cli"
        ? [entry.command, ...(entry.args || [])].join(" ")
        : [entry?.base_url, entry?.api_key_env].filter(Boolean).join(" · ");
      return `<article class="provider-row">
        <div class="provider-row-name">${providerDot(id)}<strong>${label}</strong></div>
        <div><span class="pill ${statusClass}">${status}</span></div>
        <div class="provider-row-capability">${available && !attention ? (isChatOnlyProvider(id) ? "Chat-only" : isBakeoffEligibleProvider(id) ? "Can compete" : "") : ""}</div>
        ${entry ? `<details class="row-menu" data-preserve-key="provider-${key}">
          <summary class="btn btn-icon" aria-label="Actions for ${label}">⋯</summary>
          <div class="row-menu-content">
            <button type="button" data-test-provider="${key}"${testing ? " disabled" : ""}>${testing ? "Testing…" : "Test connection"}</button>
            <button type="button" data-edit-provider="${key}">Edit</button>
            <button type="button" data-delete-provider="${key}">${confirm ? "Confirm removal" : "Remove…"}</button>
          </div>
        </details>` : ""}
        ${advanced ? `<p class="provider-row-detail">${escapeHtml([id, probe?.bin, config, entry?.model, `${routes.get(id) || 0} routes`].filter(Boolean).join(" · "))}</p>` : ""}
        ${result ? `<p class="provider-row-detail" role="status">${escapeHtml(advanced ? result.message : result.ok ? "Connection test passed." : "Connection test failed.")}</p>` : ""}
      </article>`;
    }).join("") || '<p class="hint-text">No providers reported.</p>');
    updateProvidersBadge();
  }

  // --------------------------------------------------------------------------
  // Bootstrap
  // --------------------------------------------------------------------------
  async function init() {
    initTheme();
    bindEvents();
    try {
      setAdvancedMode(localStorage.getItem(DENSITY_STORAGE_KEY) === "true", false);
    } catch {
      setAdvancedMode(false, false);
    }

    await Promise.all([loadMeta(), loadProviders(false), refreshSwarmList()]);

    // Deep-link support: ?swarm=<id>&tab=<tab>&seq=<n> (used by cross-swarm demo --open)
    const params = new URLSearchParams(window.location.search);
    const paramSwarm = params.get("swarm");
    const paramTab = params.get("tab");
    const paramSeq = params.get("seq");

    let initialId = null;
    if (paramSwarm && app.swarms.some((s) => s.id === paramSwarm)) {
      initialId = paramSwarm;
    }
    if (!initialId) {
      try {
        const saved = localStorage.getItem(SWARM_STORAGE_KEY);
        if (saved && app.swarms.some((s) => s.id === saved)) {
          initialId = saved;
        }
      } catch {
        // ignore
      }
    }
    if (!initialId && app.swarms.length > 0) {
      initialId = app.swarms[0].id;
    }

    if (initialId) {
      await selectSwarm(initialId);
      if (paramTab && TABS.includes(paramTab)) {
        switchTab(paramTab);
      }
      if (paramSeq) {
        jumpToSeq(paramSeq);
      }
    } else {
      renderAll();
    }

    // Periodically keep swarm list fresh for new swarms created via MCP/CLI
    app.swarmListTimer = setInterval(() => {
      if (!document.hidden) void refreshSwarmList();
    }, 15000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void init(), { once: true });
  } else {
    void init();
  }
})();
