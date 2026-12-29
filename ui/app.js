/* ==========================================================================
   Cross-Swarm Web UI Controller (Zero-dependency ES2022)
   Integrates with /api/* REST + SSE endpoints and window.CrossSwarmGraph
   ========================================================================== */

(() => {
  "use strict";

  const THEME_STORAGE_KEY = "cross-swarm-theme";
  const SWARM_STORAGE_KEY = "cross-swarm-active-id";
  const LONG_POST_CHARS = 580;
  const LONG_POST_LINES = 10;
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
      api_key_env: "CROSS_SWARM_PROVIDER_BRUTAL_API_KEY",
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
    meta: { providers: {}, catalog: [], patterns: [], homeDir: "" },
    swarms: [],
    activeSwarmId: null,
    snapshot: null,
    activeTab: "overview",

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
    boardMemberFilters: new Set(),
    boardFiltersOpen: false,
    followLatest: true,
    unseenCount: 0,
    expandedSeqs: new Set(),
    lastChipSig: "",
    lastFilterSig: "",
    lastSwarmSelectSig: "",
    globalAlerts: [],

    // Members state
    showKilled: false,
    expandedLogs: new Set(),
    pendingKills: new Map(),
    addDrawerOpen: false,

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
    selectedPatternId: "maker_breaker",
    modalLineup: [],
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
    titleEditor: $("title-editor"),
    swarmTitleBtn: $("swarm-title-btn"),
    swarmTitleText: $("swarm-title-text"),
    swarmTitleInput: $("swarm-title-input"),
    ssePill: $("sse-pill"),
    sseLabel: $("sse-pill")?.querySelector(".sse-label"),
    btnPauseResume: $("btn-pause-resume"),
    btnProviders: $("btn-providers"),
    providersCountBadge: $("providers-count-badge"),
    btnRunDemo: $("btn-run-demo"),
    btnNewSwarm: $("btn-new-swarm"),
    btnTheme: $("btn-theme"),

    usagePills: $("usage-pills"),
    usageMeta: $("usage-meta"),
    providerAlertBanner: $("provider-alert-banner"),

    tablist: $("main-tablist"),
    tabButtons: Array.from(document.querySelectorAll('#main-tablist [role="tab"]')),
    badges: {
      overview: $("badge-overview"),
      board: $("badge-board"),
      members: $("badge-members"),
      graph: $("badge-graph"),
      raw: $("badge-raw"),
    },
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
    overviewWorkers: $("overview-workers-section"),
    overviewThreads: $("overview-threads-section"),
    overviewComposerCard: $("overview-composer-card"),
    overviewMentionChips: $("overview-mention-chips"),
    overviewComposerInput: $("overview-composer-input"),
    overviewComposerSend: $("overview-composer-send"),

    // Board
    boardSearch: $("board-search"),
    boardFilterToggle: $("board-filter-toggle"),
    boardFilterCount: $("board-filter-count"),
    boardFilterPanel: $("board-filter-panel"),
    boardChannelSelect: $("board-channel-select"),
    boardMemberFilters: $("board-member-filters"),
    boardClearFilters: $("board-clear-filters"),
    boardFollowBtn: $("board-follow-btn"),
    boardFeed: $("board-feed"),
    btnJumpLatest: $("btn-jump-latest"),
    jumpLatestLabel: $("jump-latest-label"),
    boardMentionChips: $("board-mention-chips"),
    boardTargetChannel: $("board-target-channel"),
    boardComposerInput: $("board-composer-input"),
    boardComposerSend: $("board-composer-send"),

    // Members
    membersSummaryCount: $("members-summary-count"),
    toggleShowKilled: $("toggle-show-killed"),
    killedCountLabel: $("killed-count-label"),
    btnToggleAddMember: $("btn-toggle-add-member"),
    addMemberDrawer: $("add-member-drawer"),
    btnCloseAddMember: $("btn-close-add-member"),
    addMemberName: $("add-member-name"),
    addMemberRoute: $("add-member-route"),
    addMemberRole: $("add-member-role"),
    addMemberMode: $("add-member-mode"),
    addMemberIsolation: $("add-member-isolation"),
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
    presetGrid: $("preset-grid"),
    btnAutoRecommend: $("btn-auto-recommend"),
    recommendRationale: $("recommend-rationale"),
    newSwarmTitle: $("new-swarm-title"),
    newSwarmGoal: $("new-swarm-goal"),
    newSwarmCwd: $("new-swarm-cwd"),
    newSwarmRounds: $("new-swarm-rounds"),
    newSwarmConcurrent: $("new-swarm-concurrent"),
    newSwarmUseMock: $("new-swarm-use-mock"),
    newSwarmAutostart: $("new-swarm-autostart"),
    newSwarmCompactPacket: $("new-swarm-compact-packet"),
    lineupCountBadge: $("lineup-count-badge"),
    btnAddLineupRow: $("btn-add-lineup-row"),
    lineupList: $("lineup-list"),

    // Providers Drawer
    providersDrawer: $("providers-drawer"),
    providersDrawerClose: $("providers-drawer-close"),
    btnProvidersRefresh: $("btn-providers-refresh"),
    providersConfigError: $("providers-config-error"),
    providersBuiltinCount: $("providers-builtin-count"),
    providersBuiltinGrid: $("providers-builtin-grid"),
    providersConfiguredCount: $("providers-configured-count"),
    providersConfiguredList: $("providers-configured-list"),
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
  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#x27;");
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
      applyTheme("dark", false);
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
    if (!dom.ssePill || !dom.sseLabel) return;
    dom.ssePill.dataset.state = state;
    const labels = {
      idle: "Idle",
      connecting: "Connecting",
      connected: "Live",
      reconnecting: "Reconnecting",
      polling: "Polling",
      error: "Offline",
    };
    dom.sseLabel.textContent = labels[state] || state;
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
    };
    app.rawStale = true;

    if (sameSwarm && app.snapshot.head > prevHead && !app.followLatest) {
      app.unseenCount += app.snapshot.head - prevHead;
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
    app.snapshot.providerTotals =
      payload.providerTotals || computeProviderTotalsClient(app.snapshot.state);
    app.rawStale = true;

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderChrome();
    renderUsageStrip();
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
    renderUsageStrip();
    renderTabBadges();
    renderOverview();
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
    const mActEl = dom.membersGrid?.querySelector(
      `[data-member-activity="${CSS.escape(memberName)}"]`,
    );
    if (mActEl && prevStatus === "working" && member.activity) {
      mActEl.textContent = member.activity;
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
    if (payload.reason === "max_rounds_reached") {
      showToast("Swarm paused auto-wake: max_rounds reached. Post a follow-up or click +12 Rounds to continue.", "warn", 6500);
    }
    app.snapshot.providerTotals = computeProviderTotalsClient(app.snapshot.state);
    app.rawStale = true;

    syncSwarmSummaryFromState(app.snapshot.state, app.snapshot.head);
    renderChrome();
    renderProviderAlertBanner();
    renderUsageStrip();
    renderTabBadges();
    renderOverview();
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
    renderUsageStrip();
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
  function renderSwarmSelect() {
    if (!dom.swarmSelect) return;
    if (document.activeElement === dom.swarmSelect) return;
    if (app.swarms.length === 0) {
      if (app.lastSwarmSelectSig !== "__empty__") {
        app.lastSwarmSelectSig = "__empty__";
        dom.swarmSelect.innerHTML = '<option value="">No swarms yet</option>';
        dom.swarmSelect.disabled = true;
      }
      return;
    }
    const sig =
      `${app.activeSwarmId || ""}|` +
      app.swarms
        .map((s) => `${s.id}:${s.title}:${s.status}:${s.alert_count || 0}`)
        .join(";");
    if (sig === app.lastSwarmSelectSig) return;
    app.lastSwarmSelectSig = sig;
    dom.swarmSelect.disabled = false;
    dom.swarmSelect.innerHTML = app.swarms
      .map((s) => {
        const selected = s.id === app.activeSwarmId ? " selected" : "";
        const alertPrefix = s.alert_count > 0 ? "⚠ " : "";
        const label = `${alertPrefix}${s.title || s.id} (${s.status || "idle"})`;
        return `<option value="${escapeHtml(s.id)}"${selected}>${escapeHtml(label)}</option>`;
      })
      .join("");
  }

  function renderProviderAlertBanner() {
    if (!dom.providerAlertBanner) return;
    const activeId = app.snapshot?.state?.id || null;
    const activeSwarmAlerts = (app.snapshot?.state?.alerts || [])
      .filter((a) => !a.acknowledged)
      .map((a) => ({
        ...a,
        swarm_id: activeId,
        swarm_title: app.snapshot?.state?.title || activeId,
      }));
    const alerts = activeSwarmAlerts.length
      ? activeSwarmAlerts
      : (app.globalAlerts || []).filter((a) => !a.acknowledged);

    if (alerts.length === 0) {
      dom.providerAlertBanner.hidden = true;
      dom.providerAlertBanner.innerHTML = "";
      return;
    }

    dom.providerAlertBanner.hidden = false;
    const dismissAllHtml =
      alerts.length > 1
        ? `<div class="provider-alert-item provider-alert-summary">
            <div class="provider-alert-main">
              <span class="provider-alert-badge">Alerts (${escapeHtml(String(alerts.length))})</span>
              <span>${escapeHtml(String(alerts.length))} active provider alerts across swarms.</span>
            </div>
            <div class="provider-alert-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-ack-all="true">Dismiss All</button>
            </div>
          </div>`
        : "";
    dom.providerAlertBanner.innerHTML =
      dismissAllHtml +
      alerts
        .map((a) => {
          const badge = a.auto_failed_over ? "Auto-Failover" : "Provider Alert";
          const isOtherSwarm = Boolean(a.swarm_id && activeId && a.swarm_id !== activeId);
          const sourceBadge = isOtherSwarm
            ? `<span class="pill" title="Alert from another swarm (${escapeHtml(a.swarm_id)})">From: ${escapeHtml(a.swarm_title || a.swarm_id)}</span>`
            : "";
          const costBadge =
            a.cost_delta === "higher"
              ? '<span class="provider-alert-cost-higher">Higher Cost Tier</span>'
              : "";
          const cmdHtml = a.fix_command
            ? `<code class="provider-alert-cmd">${escapeHtml(a.fix_command)}</code>`
            : "";
          const copyBtn = a.fix_command
            ? `<button type="button" class="btn btn-secondary btn-sm" data-copy-cmd="${escapeHtml(a.fix_command)}">Copy Fix</button>`
            : "";
          const ackBtn = a.swarm_id
            ? `<button type="button" class="btn btn-secondary btn-sm" data-ack-alert="${escapeHtml(a.id || "")}" data-ack-swarm="${escapeHtml(a.swarm_id)}">Dismiss</button>`
            : "";
          return `<div class="provider-alert-item">
          <div class="provider-alert-main">
            <span class="provider-alert-badge">${escapeHtml(badge)}</span>
            ${sourceBadge}
            ${costBadge}
            <span>${escapeHtml(a.message || `${a.provider} error`)}</span>
            ${cmdHtml}
          </div>
          <div class="provider-alert-actions">
            ${copyBtn}
            ${ackBtn}
          </div>
        </div>`;
        })
        .join("");
  }

  function renderChrome() {
    const state = app.snapshot?.state;
    const hasSwarm = Boolean(state);

    if (dom.emptyState) dom.emptyState.hidden = hasSwarm;
    for (const tab of TABS) {
      const panel = dom.panels[tab];
      if (!panel) continue;
      panel.hidden = !hasSwarm || app.activeTab !== tab;
    }

    if (dom.titleEditor) dom.titleEditor.hidden = !hasSwarm;
    if (hasSwarm && dom.swarmTitleText && dom.swarmTitleInput.hidden) {
      dom.swarmTitleText.textContent = state.title || state.id;
    }

    if (dom.btnPauseResume) {
      dom.btnPauseResume.hidden = !hasSwarm;
      if (hasSwarm) {
        const paused = Boolean(state.paused);
        dom.btnPauseResume.dataset.action = paused ? "resume" : "pause";
        dom.btnPauseResume.innerHTML = paused
          ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"></polygon></svg><span>Resume</span>`
          : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg><span>Pause</span>`;
      }
    }
  }

  function renderUsageStrip() {
    if (!dom.usagePills || !dom.usageMeta) return;
    const state = app.snapshot?.state;
    const totals = app.snapshot?.providerTotals || {};

    if (!state) {
      // Show detected provider availability from /api/meta & /api/providers
      const providers = app.meta.providers || {};
      const keys = Object.keys(providers).length
        ? Object.keys(providers).sort(
            (a, b) => providerMeta(a).order - providerMeta(b).order || a.localeCompare(b),
          )
        : ["agy", "gemini", "codex", "claude", "grok", "opencode", "mock"];
      dom.usagePills.innerHTML = keys
        .map((k) => {
          const info = providerMeta(k);
          const avail = providers[k]?.available;
          const statusLabel = avail ? "ready" : "unavailable";
          return `<span class="usage-pill" title="${escapeHtml(providers[k]?.bin || providers[k]?.base_url || statusLabel)}">
            <span class="provider-dot" data-provider="${escapeHtml(k)}"${providerStyleAttr(k)}></span>
            <span class="usage-pill-name">${escapeHtml(info.label)}</span>
            <span class="usage-pill-stats">${escapeHtml(statusLabel)}</span>
          </span>`;
        })
        .join("");
      dom.usageMeta.textContent = app.meta.homeDir
        ? `Home: ${app.meta.homeDir}`
        : "";
      return;
    }

    const entries = Object.values(totals)
      .filter((t) => t.provider && t.provider !== "human")
      .sort((a, b) => providerMeta(a.provider).order - providerMeta(b.provider).order);

    if (entries.length === 0) {
      dom.usagePills.innerHTML =
        '<span class="hint-text">No worker providers registered in this swarm.</span>';
    } else {
      dom.usagePills.innerHTML = entries
        .map((t) => {
          const info = providerMeta(t.provider);
          const nonCached =
            t.non_cached ?? Math.max(0, (t.input || 0) - (t.cache_read || 0));
          const title = `${info.label}: ${nonCached} non-cached in, ${t.cache_read || 0} cache read, ${t.output || 0} output, ${t.turns || 0} turns, ${formatDuration(t.wall_ms)}`;
          return `<span class="usage-pill" title="${escapeHtml(title)}">
            <span class="provider-dot" data-provider="${escapeHtml(t.provider)}"${providerStyleAttr(t.provider)}></span>
            <span class="usage-pill-name">${escapeHtml(info.label)}</span>
            <span class="usage-pill-stats">
              <span><strong>${escapeHtml(formatTokens(nonCached))}</strong> new</span>
              <span>· <strong>${escapeHtml(formatTokens(t.cache_read || 0))}</strong> cache</span>
              <span>· <strong>${escapeHtml(String(t.turns || 0))}</strong>t</span>
              <span>· ${escapeHtml(formatDuration(t.wall_ms || 0))}</span>
            </span>
          </span>`;
        })
        .join("");
    }

    const turns = countWorkerTurns(state);
    const maxRounds = state.max_rounds || 12;
    dom.usageMeta.innerHTML = `<span>Rounds <strong>${escapeHtml(String(turns))}/${escapeHtml(String(maxRounds))}</strong></span>`;
  }

  function renderTabBadges() {
    const snap = app.snapshot;
    if (!snap?.state) {
      dom.badges.overview.hidden = true;
      dom.badges.board.textContent = "0";
      dom.badges.members.textContent = "0";
      dom.badges.graph.textContent = "0";
      dom.badges.raw.textContent = "0";
      return;
    }

    const workers = Object.values(snap.state.members || {}).filter(
      (m) => m.name !== "coordinator" && !m.killed,
    );
    const workingCount = workers.filter((m) => m.status === "working").length;
    const errorCount = workers.filter((m) => m.status === "error").length;

    if (errorCount > 0) {
      dom.badges.overview.hidden = false;
      dom.badges.overview.textContent = `${errorCount}!`;
      dom.badges.overview.classList.add("badge-alert");
    } else if (workingCount > 0) {
      dom.badges.overview.hidden = false;
      dom.badges.overview.textContent = String(workingCount);
      dom.badges.overview.classList.remove("badge-alert");
    } else {
      dom.badges.overview.hidden = true;
      dom.badges.overview.classList.remove("badge-alert");
    }

    dom.badges.board.textContent = String(snap.messages?.length || 0);
    dom.badges.members.textContent = String(workers.length);
    dom.badges.graph.textContent = String(snap.graph?.edges?.length || 0);
    dom.badges.raw.textContent = String(snap.events?.length || 0);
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
  // TAB 1: Overview
  // --------------------------------------------------------------------------
  function renderOverview() {
    const snap = app.snapshot;
    if (!snap?.state) {
      if (dom.overviewComposerCard) dom.overviewComposerCard.hidden = true;
      return;
    }

    const state = snap.state;
    const messages = snap.messages || [];
    const workers = Object.values(state.members || {}).filter(
      (m) => m.name !== "coordinator" && !m.killed,
    );
    const turns = countWorkerTurns(state);
    const maxRounds = Math.max(1, Number(state.max_rounds) || 12);
    const pct = Math.min(100, Math.round((turns / maxRounds) * 100));

    // 1. Goal Hero Card
    const goalTitle = state.goal?.title || state.title || "Swarm Goal";
    const goalLine = state.goal?.line || "";
    dom.overviewHero.innerHTML = `
      <div class="hero-card">
        <div class="hero-top">
          <div class="hero-pills">
            <span class="pill pill-pattern">${escapeHtml(getPatternLabel(state.pattern))}</span>
            <span class="pill pill-status-${escapeHtml(state.status || "idle")}">${escapeHtml(state.status || "idle")}</span>
            ${state.compact_packets || state.compact_packet ? '<span class="pill pill-compact" title="Compact AI-to-AI Packet Mode active">Compact Packet</span>' : ""}
            <span class="pill">${escapeHtml(String(workers.length))} active worker${workers.length === 1 ? "" : "s"}</span>
            <span class="pill">${escapeHtml(String(messages.length))} post${messages.length === 1 ? "" : "s"}</span>
          </div>
          <div class="hero-pills">
            <button type="button" class="btn btn-secondary btn-sm" data-nav-tab="board">Open Board</button>
            <button type="button" class="btn btn-secondary btn-sm" data-nav-tab="graph">View Graph</button>
          </div>
        </div>
        <h1 class="hero-goal-title">${escapeHtml(goalTitle)}</h1>
        ${goalLine ? `<p class="hero-goal-line">${escapeHtml(goalLine)}</p>` : ""}
        <div class="hero-footer">
          <span class="cwd-badge" title="${escapeHtml(state.cwd || "")}">${escapeHtml(state.cwd || "Server CWD")}</span>
          <div class="rounds-progress">
            <span>Rounds ${escapeHtml(String(turns))}/${escapeHtml(String(maxRounds))}</span>
            <div class="progress-track" aria-hidden="true">
              <div class="progress-fill" style="width:${pct}%"></div>
            </div>
          </div>
        </div>
      </div>
    `;

    // 2. Attention / Error / Stall Strip
    const alerts = [];
    const errored = workers.filter((m) => m.status === "error" || m.last_error);
    for (const m of errored) {
      alerts.push({
        level: "error",
        title: `${m.name} error`,
        detail: m.last_error || "Last turn failed.",
        actionLabel: "Inspect in Members",
        actionTab: "members",
      });
    }
    if (state.paused) {
      alerts.push({
        level: "warn",
        title: "Swarm is paused",
        detail: "Queued @mention wakeups are held until resumed.",
        actionLabel: "Resume Swarm",
        actionControl: "resume",
      });
    }
    const latestMsg = messages.at(-1);
    const blockedMsg = [...messages]
      .slice(-3)
      .reverse()
      .find(
        (m) =>
          (m.tags || []).includes("blocked") ||
          (m.tags || []).includes("stall"),
      );
    if (blockedMsg) {
      alerts.push({
        level: "warn",
        title: `${blockedMsg.agent} flagged [${(blockedMsg.tags || []).join(", ")}]`,
        detail: `Post #${blockedMsg.seq}: ${String(blockedMsg.text || "").slice(0, 140)}`,
        actionLabel: `Jump to #${blockedMsg.seq}`,
        actionSeq: blockedMsg.seq,
      });
    }
    if (turns >= maxRounds && state.status !== "completed") {
      alerts.push({
        level: "warn",
        title: "Max rounds reached",
        detail: `Reached ${turns}/${maxRounds} completed board rounds. Post a follow-up message (auto-bumps +12) or click +12 Rounds to resume.`,
        actionLabel: "+12 Rounds",
        actionControl: "extend_rounds",
      });
    }
    if (state.status === "completed") {
      const closedBy = state.closed_by || latestMsg?.agent;
      const closedSeq = state.closed_seq || latestMsg?.seq;
      alerts.push({
        level: "ok",
        title: "Swarm completed",
        detail: closedSeq && closedBy
          ? `Closed at #${closedSeq} by ${closedBy}. Post a new message to reopen if needed.`
          : "All verification checks signed off.",
        actionLabel: closedSeq ? `View #${closedSeq}` : "",
        actionSeq: closedSeq,
      });
    }

    if (alerts.length === 0) {
      dom.overviewAlerts.innerHTML = "";
    } else {
      dom.overviewAlerts.innerHTML = `<div class="alerts-stack">${alerts
        .map((a) => {
          let btnHtml = "";
          if (a.actionControl) {
            btnHtml = `<button type="button" class="btn btn-secondary btn-sm" data-control-action="${escapeHtml(a.actionControl)}">${escapeHtml(a.actionLabel)}</button>`;
          } else if (a.actionSeq) {
            btnHtml = `<button type="button" class="btn btn-secondary btn-sm" data-jump-seq="${escapeHtml(String(a.actionSeq))}">${escapeHtml(a.actionLabel)}</button>`;
          } else if (a.actionTab) {
            btnHtml = `<button type="button" class="btn btn-secondary btn-sm" data-nav-tab="${escapeHtml(a.actionTab)}">${escapeHtml(a.actionLabel)}</button>`;
          }
          return `<div class="alert-banner" data-level="${escapeHtml(a.level)}">
            <div class="alert-content">
              <span class="alert-title">${escapeHtml(a.title)}</span>
              <span class="alert-detail">${escapeHtml(a.detail)}</span>
            </div>
            ${btnHtml}
          </div>`;
        })
        .join("")}</div>`;
    }

    // 3. Active Workers Strip
    const sortedWorkers = [...workers].sort((a, b) => {
      const rank = (m) =>
        m.status === "working" ? 0 : m.status === "error" ? 1 : 2;
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });

    if (sortedWorkers.length === 0) {
      dom.overviewWorkers.innerHTML = "";
    } else {
      dom.overviewWorkers.innerHTML = `
        <div class="card">
          <div class="card-header-row">
            <h2 class="section-heading">Active Workers</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav-tab="members">Manage Roster →</button>
          </div>
          <div class="workers-strip">
            ${sortedWorkers
              .map((m) => {
                const isWorking = m.status === "working";
                const activityBlock = isWorking
                  ? `<div class="activity-shimmer">
                      <span class="status-dot" style="background:var(--ok)"></span>
                      <span class="activity-shimmer-text" data-overview-activity="${escapeHtml(m.name)}">${escapeHtml(m.activity || "Working...")}</span>
                    </div>`
                  : `<div class="activity-idle-line">
                      <span>${escapeHtml(m.status === "error" ? m.last_error || "Error" : m.status || "waiting")}</span>
                      <span>${escapeHtml(String(m.turns || 0))}t · ${escapeHtml(String(m.posts || 0))}p</span>
                    </div>`;
                return `<div class="worker-mini-card" data-status="${escapeHtml(m.status || "waiting")}">
                  <div class="worker-mini-head">
                    <div class="worker-identity">
                      <span class="provider-dot" data-provider="${escapeHtml(m.provider)}"${providerStyleAttr(m.provider)}></span>
                      <span class="worker-name">${escapeHtml(m.name)}</span>
                      <span class="worker-role">${escapeHtml(m.role || "worker")}</span>
                    </div>
                    <span class="pill pill-status-${escapeHtml(m.status || "waiting")}">${escapeHtml(m.status || "waiting")}</span>
                  </div>
                  <div class="worker-model-line">
                    <span>${escapeHtml(m.model || m.provider)}${m.effort ? ` · ${escapeHtml(m.effort)}` : ""}</span>
                    <span>${escapeHtml(m.mode || "write")}</span>
                  </div>
                  ${activityBlock}
                </div>`;
              })
              .join("")}
          </div>
        </div>
      `;
    }

    // 4. Outcome-Grouped Thread Cards
    const threads =
      Array.isArray(state.threads) && state.threads.length > 0
        ? state.threads
        : [
            {
              id: "t-default",
              title: goalTitle,
              goal: goalLine || "Shared swarm objective",
              members: workers.map((w) => w.name),
            },
          ];

    dom.overviewThreads.innerHTML = `
      <div class="card">
        <div class="card-header-row">
          <h2 class="section-heading">Outcome Threads</h2>
          <span class="muted-count">${escapeHtml(String(threads.length))} thread${threads.length === 1 ? "" : "s"}</span>
        </div>
        <div class="threads-grid">
          ${threads
            .map((t) => {
              const tMembers = Array.isArray(t.members) ? t.members : [];
              const memberSet = new Set(tMembers);
              const matchingMsgs = messages.filter(
                (msg) =>
                  memberSet.has(msg.agent) ||
                  (msg.mentions || []).some((mn) => memberSet.has(mn)),
              );
              const last = matchingMsgs.at(-1) || messages.at(-1);
              return `<div class="thread-card">
                <div class="card-header-row" style="margin-bottom:0">
                  <h3 class="thread-title">${escapeHtml(t.title || t.id)}</h3>
                  <span class="pill">${escapeHtml(String(matchingMsgs.length))} post${matchingMsgs.length === 1 ? "" : "s"}</span>
                </div>
                ${t.goal ? `<p class="thread-goal">${escapeHtml(t.goal)}</p>` : ""}
                <div class="thread-members">
                  ${tMembers
                    .map((name) => {
                      const mem = state.members?.[name];
                      const prov = mem?.provider || "mock";
                      return `<span class="pill">
                        <span class="provider-dot" data-provider="${escapeHtml(prov)}"${providerStyleAttr(prov)}></span>
                        <span>${escapeHtml(name)}</span>
                      </span>`;
                    })
                    .join("")}
                </div>
                <div class="thread-latest">
                  ${
                    last
                      ? `<span class="thread-latest-snippet"><strong>@${escapeHtml(last.agent)}</strong>: ${escapeHtml(String(last.text || "").slice(0, 90))}</span>
                         <button type="button" class="seq-jump-pill" data-jump-seq="${escapeHtml(String(last.seq))}">#${escapeHtml(String(last.seq))}</button>`
                      : `<span class="hint-text">No posts yet.</span>`
                  }
                </div>
              </div>`;
            })
            .join("")}
        </div>
      </div>
    `;

    // 5. Quick Composer visibility + mention chips
    if (dom.overviewComposerCard) dom.overviewComposerCard.hidden = false;
    syncMentionChips();
  }

  function syncMentionChips() {
    const state = app.snapshot?.state;
    if (!state) return;
    const alive = Object.values(state.members || {})
      .filter((m) => m.name !== "coordinator" && !m.killed)
      .map((m) => ({ name: m.name, provider: m.provider }));
    const sig = alive.map((a) => `${a.name}:${a.provider}`).join("|");
    if (sig === app.lastChipSig) return;
    app.lastChipSig = sig;

    const chipsHtml = [
      `<button type="button" class="mention-chip-btn" data-insert-mention="@all">@all</button>`,
      ...alive.map(
        (m) =>
          `<button type="button" class="mention-chip-btn" data-insert-mention="@${escapeHtml(m.name)}">
            <span class="provider-dot" data-provider="${escapeHtml(m.provider)}"${providerStyleAttr(m.provider)}></span>
            <span>@${escapeHtml(m.name)}</span>
          </button>`,
      ),
    ].join("");

    if (dom.overviewMentionChips) dom.overviewMentionChips.innerHTML = chipsHtml;
    if (dom.boardMentionChips) dom.boardMentionChips.innerHTML = chipsHtml;
  }

  // --------------------------------------------------------------------------
  // TAB 2: Board (Grouped Feed, Mentions, #seq Jump, Search/Filters, Composer)
  // --------------------------------------------------------------------------
  function formatInlineTokens(rawText, membersMap, validSeqs) {
    let html = escapeHtml(rawText);

    // Channel mentions @#channel
    html = html.replace(
      /(^|[^A-Za-z0-9_@])@#([A-Za-z0-9_-]+)/g,
      (_, lead, ch) =>
        `${lead}<span class="mention-pill" data-provider="human">@#${ch}</span>`,
    );

    // Member & @all mentions
    html = html.replace(
      /(^|[^A-Za-z0-9_@])@([A-Za-z0-9_-]+)/g,
      (full, lead, token) => {
        const lower = token.toLowerCase();
        if (lower === "all") {
          return `${lead}<span class="mention-pill" data-provider="all">@all</span>`;
        }
        const matchedKey = Object.keys(membersMap || {}).find(
          (k) => k.toLowerCase() === lower,
        );
        if (matchedKey) {
          const prov = membersMap[matchedKey]?.provider || "mock";
          return `${lead}<span class="mention-pill" data-provider="${escapeHtml(prov)}"${providerStyleAttr(prov)}>@${token}</span>`;
        }
        return full;
      },
    );

    // Clickable #seq citations (only when seq exists in board)
    html = html.replace(/(^|[^A-Za-z0-9_#/&])#(\d+)\b/g, (full, lead, num) => {
      const seqNum = Number(num);
      if (validSeqs.has(seqNum)) {
        return `${lead}<button type="button" class="seq-jump-pill" data-jump-seq="${seqNum}" title="Jump to post #${seqNum}">#${seqNum}</button>`;
      }
      return full;
    });

    return html;
  }

  function formatMessageBody(text, membersMap, validSeqs) {
    const raw = String(text || "");
    // Split fenced code blocks first so their contents stay verbatim and escaped
    const fenceParts = raw.split(/(```[\s\S]*?```)/g);
    return fenceParts
      .map((part) => {
        if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
          const inner = part
            .slice(3, -3)
            .replace(/^[a-zA-Z0-9_-]*\r?\n/, "");
          return `<pre class="code-block"><code>${escapeHtml(inner)}</code></pre>`;
        }
        // Split inline code spans
        const codeParts = part.split(/(`[^`\n]+`)/g);
        return codeParts
          .map((seg) => {
            if (seg.startsWith("`") && seg.endsWith("`") && seg.length >= 2) {
              return `<code class="inline-code">${escapeHtml(seg.slice(1, -1))}</code>`;
            }
            return formatInlineTokens(seg, membersMap, validSeqs);
          })
          .join("");
      })
      .join("");
  }

  function syncBoardFilterControls() {
    const state = app.snapshot?.state;
    const messages = app.snapshot?.messages || [];
    if (!state) return;

    const channels = new Set(Object.keys(state.channels || { main: {} }));
    for (const msg of messages) {
      if (msg.channel) channels.add(msg.channel);
    }
    const members = Object.values(state.members || {});
    const sig = [
      [...channels].sort().join(","),
      members.map((m) => `${m.name}:${m.provider}`).join(","),
      [...app.boardMemberFilters].sort().join(","),
      app.boardChannel,
    ].join("||");

    if (sig !== app.lastFilterSig) {
      app.lastFilterSig = sig;
      if (dom.boardChannelSelect) {
        dom.boardChannelSelect.innerHTML = [
          `<option value="">All channels</option>`,
          ...[...channels].sort().map(
            (ch) =>
              `<option value="${escapeHtml(ch)}"${app.boardChannel === ch ? " selected" : ""}>#${escapeHtml(ch)}</option>`,
          ),
        ].join("");
      }
      if (dom.boardMemberFilters) {
        dom.boardMemberFilters.innerHTML = members
          .map((m) => {
            const active = app.boardMemberFilters.has(m.name);
            return `<button type="button" class="filter-chip" data-filter-member="${escapeHtml(m.name)}" aria-pressed="${active ? "true" : "false"}">
              <span class="provider-dot" data-provider="${escapeHtml(m.provider)}"${providerStyleAttr(m.provider)}></span>
              <span>${escapeHtml(m.name)}</span>
            </button>`;
          })
          .join("");
      }
    }

    const activeFilters =
      (app.boardChannel ? 1 : 0) + app.boardMemberFilters.size;
    if (dom.boardFilterCount) {
      dom.boardFilterCount.hidden = activeFilters === 0;
      dom.boardFilterCount.textContent = String(activeFilters);
    }
    if (dom.boardClearFilters) {
      dom.boardClearFilters.hidden = activeFilters === 0 && !app.boardSearch;
    }
    if (dom.boardTargetChannel) {
      dom.boardTargetChannel.textContent = `#${app.boardChannel || "main"}`;
    }
  }

  function renderBoard(isIncremental = false) {
    const snap = app.snapshot;
    if (!snap?.state || !dom.boardFeed) return;

    syncMentionChips();
    syncBoardFilterControls();

    const state = snap.state;
    const allMessages = snap.messages || [];
    const membersMap = state.members || {};
    const validSeqs = new Set(allMessages.map((m) => m.seq));

    const query = app.boardSearch.trim().toLowerCase();
    const filtered = allMessages.filter((msg) => {
      if (app.boardChannel && (msg.channel || "main") !== app.boardChannel) {
        return false;
      }
      if (app.boardMemberFilters.size > 0) {
        const hitAuthor = app.boardMemberFilters.has(msg.agent);
        const hitMention = (msg.mentions || []).some((mn) =>
          app.boardMemberFilters.has(mn),
        );
        if (!hitAuthor && !hitMention) return false;
      }
      if (query) {
        const hay = `${msg.agent} #${msg.seq} ${msg.text} ${(msg.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      dom.boardFeed.innerHTML = `<div class="board-empty">${
        allMessages.length === 0
          ? "No messages posted yet. Send a message below with @member to kick off the swarm."
          : "No messages match your current search or filters."
      }</div>`;
      updateJumpLatestPill();
      return;
    }

    // Group consecutive posts by same agent + channel within GROUP_WINDOW_MS
    const groups = [];
    for (const msg of filtered) {
      const prev = groups.at(-1);
      const msgTime = msg.time ? new Date(msg.time).getTime() : 0;
      const prevLast = prev?.items.at(-1);
      const prevTime = prevLast?.time ? new Date(prevLast.time).getTime() : 0;
      const sameGroup =
        prev &&
        prev.agent === msg.agent &&
        prev.channel === (msg.channel || "main") &&
        Math.abs(msgTime - prevTime) <= GROUP_WINDOW_MS;
      if (sameGroup) {
        prev.items.push(msg);
      } else {
        groups.push({
          agent: msg.agent,
          channel: msg.channel || "main",
          items: [msg],
        });
      }
    }

    const prevScrollTop = dom.boardFeed.scrollTop;

    dom.boardFeed.innerHTML = groups
      .map((g) => {
        const member = membersMap[g.agent];
        const provider = member?.provider || (g.agent === "coordinator" ? "human" : "mock");
        const metaStr = member
          ? member.provider === "human"
            ? "coordinator"
            : `${member.model || member.provider}${member.role ? ` · ${member.role}` : ""}`
          : "";

        const itemsHtml = g.items
          .map((msg) => {
            const text = String(msg.text || "");
            const lineCount = text.split("\n").length;
            const isLong =
              text.length > LONG_POST_CHARS || lineCount > LONG_POST_LINES;
            const isExpanded = app.expandedSeqs.has(msg.seq);
            const collapsedClass = isLong && !isExpanded ? " is-collapsed" : "";
            const tagsHtml = (msg.tags || [])
              .map(
                (t) =>
                  `<span class="tag-badge" data-tag="${escapeHtml(String(t).toLowerCase())}">[${escapeHtml(t)}]</span>`,
              )
              .join("");

            return `<div class="msg-item" id="msg-seq-${escapeHtml(String(msg.seq))}" data-seq="${escapeHtml(String(msg.seq))}">
              <div class="msg-item-meta">
                <div class="msg-meta-left">
                  <button type="button" class="seq-anchor" data-cite-seq="${escapeHtml(String(msg.seq))}" title="Insert #${escapeHtml(String(msg.seq))} citation into composer">#${escapeHtml(String(msg.seq))}</button>
                  ${tagsHtml}
                </div>
                <div class="msg-meta-right">
                  <span class="msg-time" title="${escapeHtml(msg.time || "")}">${escapeHtml(formatShortTime(msg.time))}</span>
                </div>
              </div>
              <div class="msg-body${collapsedClass}">${formatMessageBody(text, membersMap, validSeqs)}</div>
              ${
                isLong
                  ? `<button type="button" class="btn btn-ghost msg-expand-btn" data-toggle-expand="${escapeHtml(String(msg.seq))}">${isExpanded ? "Show less" : "Show more"}</button>`
                  : ""
              }
            </div>`;
          })
          .join("");

        return `<article class="msg-group" data-provider="${escapeHtml(provider)}"${providerStyleAttr(provider)}>
          <div class="msg-group-header">
            <div class="msg-author-wrap">
              <span class="provider-dot" data-provider="${escapeHtml(provider)}"${providerStyleAttr(provider)}></span>
              <span class="msg-author">${escapeHtml(g.agent)}</span>
              ${metaStr ? `<span class="msg-author-meta">${escapeHtml(metaStr)}</span>` : ""}
            </div>
            ${
              g.channel !== "main"
                ? `<span class="msg-channel-pill">#${escapeHtml(g.channel)}</span>`
                : ""
            }
          </div>
          ${itemsHtml}
        </article>`;
      })
      .join("");

    if (app.followLatest) {
      scrollBoardToBottom(isIncremental);
    } else {
      dom.boardFeed.scrollTop = prevScrollTop;
    }
    updateJumpLatestPill();
  }

  function isFeedNearBottom() {
    if (!dom.boardFeed) return true;
    const gap =
      dom.boardFeed.scrollHeight -
      dom.boardFeed.scrollTop -
      dom.boardFeed.clientHeight;
    return gap <= 48;
  }

  function scrollBoardToBottom(smooth = false) {
    if (!dom.boardFeed) return;
    app.unseenCount = 0;
    dom.boardFeed.scrollTo({
      top: dom.boardFeed.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
    updateJumpLatestPill();
  }

  function setFollowLatest(enabled) {
    app.followLatest = Boolean(enabled);
    if (dom.boardFollowBtn) {
      dom.boardFollowBtn.setAttribute(
        "aria-pressed",
        app.followLatest ? "true" : "false",
      );
    }
    if (app.followLatest) {
      scrollBoardToBottom(true);
    } else {
      updateJumpLatestPill();
    }
  }

  function updateJumpLatestPill() {
    if (!dom.btnJumpLatest || !dom.jumpLatestLabel) return;
    const show =
      app.activeTab === "board" && (!isFeedNearBottom() || app.unseenCount > 0);
    dom.btnJumpLatest.hidden = !show;
    dom.jumpLatestLabel.textContent =
      app.unseenCount > 0
        ? `${app.unseenCount} new post${app.unseenCount === 1 ? "" : "s"}`
        : "Jump to latest";
  }

  function jumpToSeq(seq) {
    const seqNum = Number(seq);
    if (!Number.isFinite(seqNum)) return;
    if (app.activeTab !== "board") {
      switchTab("board");
    }
    setFollowLatest(false);

    let target = document.getElementById(`msg-seq-${seqNum}`);
    if (!target) {
      // Clear filters if target post was filtered out
      app.boardSearch = "";
      app.boardChannel = "";
      app.boardMemberFilters.clear();
      if (dom.boardSearch) dom.boardSearch.value = "";
      app.lastFilterSig = "";
      renderBoard(false);
      target = document.getElementById(`msg-seq-${seqNum}`);
    }
    if (!target) {
      showToast(`Post #${seqNum} not found on board.`, "warn");
      return;
    }

    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.remove("flash-highlight");
    void target.offsetWidth; // trigger reflow for replay
    target.classList.add("flash-highlight");
  }

  function insertMentionInto(textarea, mention) {
    if (!textarea) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const padBefore = before && !/\s$/.test(before) ? " " : "";
    const insertion = `${padBefore}${mention} `;
    textarea.value = before + insertion + after;
    const caret = before.length + insertion.length;
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  }

  // --------------------------------------------------------------------------
  // TAB 3: Members (Ordered Active -> Waiting -> Killed, Actions, Activity Log)
  // --------------------------------------------------------------------------
  function buildCatalogOptionsHtml(selectedProvider, selectedModel, selectedEffort) {
    const catalog = app.meta.catalog || [];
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
        const groupLabel = `${pInfo.label}${avail === false ? " (offline)" : ""}`;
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

    if (!matched && selectedProvider && selectedModel) {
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
    if (!state || !dom.membersGrid) return;

    // Avoid blowing away an actively open <select> dropdown in the members grid
    if (
      document.activeElement &&
      dom.membersGrid.contains(document.activeElement) &&
      document.activeElement.tagName === "SELECT"
    ) {
      return;
    }

    const allMembers = Object.values(state.members || {});
    const killedCount = allMembers.filter((m) => m.killed).length;
    const activeWorkers = allMembers.filter(
      (m) => m.name !== "coordinator" && m.provider !== "human" && !m.killed,
    ).length;
    const hasCoordinator = allMembers.some(
      (m) => m.name === "coordinator" || m.provider === "human",
    );

    if (dom.membersSummaryCount) {
      const parts = [
        `${activeWorkers} worker${activeWorkers === 1 ? "" : "s"}`,
      ];
      if (hasCoordinator) parts.push("+coordinator");
      if (killedCount > 0) parts.push(`${killedCount} killed`);
      dom.membersSummaryCount.textContent = parts.join(" · ");
    }
    if (dom.killedCountLabel) {
      dom.killedCountLabel.textContent = `(${killedCount})`;
    }

    const visible = allMembers
      .filter((m) => app.showKilled || !m.killed)
      .sort((a, b) => {
        const rank = (m) => {
          if (m.killed || m.status === "killed") return 5;
          if (m.status === "working") return 0;
          if (m.status === "error") return 1;
          if (m.name === "coordinator") return 4;
          if (m.status === "paused") return 3;
          return 2; // waiting
        };
        return rank(a) - rank(b) || a.name.localeCompare(b.name);
      });

    if (visible.length === 0) {
      dom.membersGrid.innerHTML =
        '<div class="card"><span class="hint-text">No members to display.</span></div>';
      return;
    }

    dom.membersGrid.innerHTML = visible
      .map((m) => {
        const isCoord = m.name === "coordinator" || m.provider === "human";
        const isKilled = Boolean(m.killed);
        const isWorking = m.status === "working";
        const tokens = m.tokens || {};
        const totalIn = Number(tokens.input) || 0;
        const cacheRead = Number(tokens.cache_read) || 0;
        const output = Number(tokens.output) || 0;
        const nonCached = Math.max(0, totalIn - cacheRead);
        const log = Array.isArray(m.activity_log) ? m.activity_log : [];
        const logExpanded = app.expandedLogs.has(m.name);
        const confirmingKill = app.pendingKills.has(m.name);

        const activityHtml = isWorking
          ? `<div class="activity-shimmer">
              <span class="status-dot" style="background:var(--ok)"></span>
              <span class="activity-shimmer-text" data-member-activity="${escapeHtml(m.name)}">${escapeHtml(m.activity || "Working...")}</span>
            </div>`
          : "";

        const errorHtml =
          m.last_error && !isKilled
            ? `<div class="member-error-box">${escapeHtml(m.last_error)}</div>`
            : "";

        const failoverHtml =
          m.failover && !isKilled
            ? `<div class="failover-badge">
                <span>⚠ Auto-failover from <strong>${escapeHtml(m.failover.from_provider)}/${escapeHtml(m.failover.from_model)}</strong> (${escapeHtml(m.failover.reason || "error")}${m.failover.cost_delta === "higher" ? " · HIGHER COST" : ""})${m.failover.fix_command ? ` — run <code>${escapeHtml(m.failover.fix_command)}</code>` : ""}</span>
              </div>`
            : "";

        const worktreeBadge = m.worktree
          ? `<span class="pill" title="${escapeHtml(m.worktree)}">worktree${m.branch ? `: ${escapeHtml(m.branch)}` : ""}</span>`
          : "";

        const retryBtn =
          m.status === "error" || m.last_error
            ? `<button type="button" class="btn btn-primary btn-sm" data-retry-member="${escapeHtml(m.name)}" title="Retry member with preserved unread messages">Retry</button>`
            : "";

        const actionsHtml =
          !isCoord && !isKilled
            ? `<div class="member-actions">
                <select class="select-input model-switch-select" data-switch-member="${escapeHtml(m.name)}" aria-label="Switch model for ${escapeHtml(m.name)}">
                  ${buildCatalogOptionsHtml(m.provider, m.model, m.effort)}
                </select>
                ${retryBtn}
                <button type="button" class="btn btn-secondary btn-sm" data-stop-member="${escapeHtml(m.name)}" title="Abort active turn and clear queued wakeups">Stop</button>
                <button type="button" class="btn btn-danger btn-sm" data-kill-member="${escapeHtml(m.name)}">${confirmingKill ? "Confirm Kill?" : "Kill"}</button>
              </div>`
            : "";

        return `<article class="member-card" data-member-card="${escapeHtml(m.name)}" data-status="${escapeHtml(m.status || "waiting")}" data-killed="${isKilled ? "true" : "false"}">
          <div class="member-head">
            <div class="member-title-col">
              <div class="member-name-row">
                <span class="provider-dot" data-provider="${escapeHtml(m.provider)}"${providerStyleAttr(m.provider)}></span>
                <span class="member-name">${escapeHtml(m.name)}</span>
                <span class="pill">${escapeHtml(m.role || "worker")}</span>
              </div>
              <div class="member-badges">
                <span class="pill pill-provider" data-provider="${escapeHtml(m.provider)}"${providerStyleAttr(m.provider)}>${escapeHtml(m.provider)} · ${escapeHtml(m.model || "default")}${m.effort ? ` · ${escapeHtml(m.effort)}` : ""}</span>
                <span class="pill">${escapeHtml(m.mode || "write")}</span>
                ${worktreeBadge}
              </div>
            </div>
            <span class="pill pill-status-${escapeHtml(m.status || "waiting")}">${escapeHtml(m.status || "waiting")}</span>
          </div>

          ${m.brief ? `<p class="member-brief" title="${escapeHtml(m.brief)}">${escapeHtml(m.brief)}</p>` : ""}
          ${failoverHtml}
          ${activityHtml}
          ${errorHtml}

          <div class="member-stats">
            <div class="stat-cell" title="${escapeHtml(m.provider_steps ? `${m.provider_steps} internal tool steps` : "Board turns")}">
              <span class="stat-label">Rounds</span>
              <span class="stat-value">${escapeHtml(String(m.board_turns ?? m.turns ?? 0))}</span>
            </div>
            <div class="stat-cell">
              <span class="stat-label">Posts</span>
              <span class="stat-value">${escapeHtml(String(m.posts || 0))}</span>
            </div>
            <div class="stat-cell">
              <span class="stat-label">Tokens</span>
              <span class="stat-value">${escapeHtml(formatTokens(nonCached + output))}</span>
            </div>
            <div class="stat-cell">
              <span class="stat-label">Elapsed</span>
              <span class="stat-value">${escapeHtml(formatDuration(m.wall_ms || 0))}</span>
            </div>
          </div>

          <div class="member-tokens-line">
            <span>new ${escapeHtml(formatTokens(nonCached))} · cache ${escapeHtml(formatTokens(cacheRead))} · out ${escapeHtml(formatTokens(output))}</span>
            ${m.errors ? `<span style="color:var(--danger)">${escapeHtml(String(m.errors))} err</span>` : ""}
          </div>

          ${
            !isCoord
              ? `<div class="activity-accordion">
                  <button type="button" class="activity-toggle-btn" data-toggle-log="${escapeHtml(m.name)}" aria-expanded="${logExpanded ? "true" : "false"}">
                    <span data-member-log-count="${escapeHtml(m.name)}">Recent activity (${escapeHtml(String(log.length))})</span>
                    <span>${logExpanded ? "▾" : "▸"}</span>
                  </button>
                  <ul class="activity-timeline" data-member-log="${escapeHtml(m.name)}" ${logExpanded ? "" : "hidden"}>
                    ${renderActivityLogItems(log)}
                  </ul>
                </div>`
              : ""
          }

          ${actionsHtml}
        </article>`;
      })
      .join("");
  }

  function populateAddMemberRoutes() {
    if (!dom.addMemberRoute) return;
    const defaultItem = app.meta.catalog?.[0];
    dom.addMemberRoute.innerHTML = buildCatalogOptionsHtml(
      defaultItem?.provider || "codex",
      defaultItem?.model || "gpt-6.2-sol",
      defaultItem?.effort || "high",
    );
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
        onSelectMember: (memberName) => {
          if (!memberName) return;
          switchTab("members");
          const card = dom.membersGrid?.querySelector(
            `[data-member-card="${CSS.escape(memberName)}"]`,
          );
          if (card) {
            card.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        },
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

  function updateGraphView() {
    if (!app.snapshot?.state) return;
    if (app.activeTab !== "graph") {
      app.graphDirty = true;
      return;
    }
    ensureGraphMounted();
    if (!app.graphMounted) return;
    app.graphDirty = false;
    try {
      // Pass fresh shallow array copy so CrossSwarmGraph detects length deltas (Live +N badge).
      window.CrossSwarmGraph?.update?.({
        state: app.snapshot.state,
        messages: [...(app.snapshot.messages || [])],
        graph: app.snapshot.graph || { nodes: [], edges: [] },
      });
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
    if (!snap?.state) {
      dom.telemetryTbody.innerHTML = "";
      dom.telemetryTfoot.innerHTML = "";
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
    if (!app.activeSwarmId) return;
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
    app.rawLoading = true;
    renderRawCodeView();
    try {
      const data = await apiFetch(`./api/swarms/${encodeURIComponent(targetId)}/raw`);
      if (app.activeSwarmId === targetId) {
        app.rawData = data;
        app.rawSwarmId = targetId;
        app.rawStale = false;
      }
    } catch (err) {
      showToast(`Failed to fetch raw files: ${err.message}`, "error");
    } finally {
      app.rawLoading = false;
      renderRawCodeView();
    }
  }

  // --------------------------------------------------------------------------
  // Tab Switching & Full ARIA Keyboard Nav (ArrowLeft/Right/Home/End)
  // --------------------------------------------------------------------------
  function switchTab(nextTab, focusTabBtn = false) {
    if (!TABS.includes(nextTab)) return;
    app.activeTab = nextTab;

    for (const btn of dom.tabButtons) {
      const isSelected = btn.dataset.tab === nextTab;
      btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      btn.tabIndex = isSelected ? 0 : -1;
      if (isSelected) {
        if (focusTabBtn) btn.focus();
        btn.scrollIntoView?.({ inline: "nearest", block: "nearest", behavior: "smooth" });
      }
    }

    const hasSwarm = Boolean(app.snapshot?.state);
    for (const tab of TABS) {
      const panel = dom.panels[tab];
      if (!panel) continue;
      panel.hidden = !hasSwarm || tab !== nextTab;
    }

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
    renderUsageStrip();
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
      };
      renderEmptyProviders();
      populateAddMemberRoutes();
      renderUsageStrip();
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
    closeStream();
    app.activeSwarmId = swarmId || null;
    app.snapshot = null;
    app.rawData = null;
    app.rawSwarmId = null;
    app.rawStale = false;
    app.unseenCount = 0;
    app.expandedSeqs.clear();
    app.expandedLogs.clear();
    app.boardMemberFilters.clear();
    app.boardChannel = "";
    app.boardSearch = "";
    if (dom.boardSearch) dom.boardSearch.value = "";
    app.lastChipSig = "";
    app.lastFilterSig = "";

    try {
      if (swarmId) localStorage.setItem(SWARM_STORAGE_KEY, swarmId);
      else localStorage.removeItem(SWARM_STORAGE_KEY);
    } catch {
      // ignore
    }

    renderSwarmSelect();

    if (!swarmId) {
      renderAll();
      return;
    }

    try {
      const snap = await apiFetch(`./api/swarms/${encodeURIComponent(swarmId)}`);
      if (app.activeSwarmId !== swarmId) return;
      applyFullSnapshot(snap);
      connectStream(swarmId);
      if (app.activeTab === "raw") {
        void fetchRawData(true);
      }
    } catch (err) {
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
        switchTab("overview");
      }
    } catch (err) {
      showToast(`Failed to launch demo: ${err.message}`, "error");
    } finally {
      for (const b of btns) b.disabled = false;
    }
  }

  async function sendBoardMessage(textarea, channel = "main", sendBtn = null) {
    if (!app.activeSwarmId || !textarea) return;
    const text = textarea.value.trim();
    if (!text) return;
    if (sendBtn) sendBtn.disabled = true;
    try {
      await apiFetch(
        `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/messages`,
        {
          method: "POST",
          body: { agent: "coordinator", text, channel: channel || "main" },
        },
      );
      textarea.value = "";
      textarea.focus();
      if (app.activeTab === "board") {
        setFollowLatest(true);
      }
    } catch (err) {
      showToast(`Failed to post message: ${err.message}`, "error");
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  async function runControlAction(action, extra = {}) {
    if (!app.activeSwarmId) return;
    try {
      const res = await apiFetch(
        `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/control`,
        { method: "POST", body: { action, ...extra } },
      );
      if (res?.state && app.snapshot) {
        app.snapshot.state = res.state;
        syncSwarmSummaryFromState(res.state, app.snapshot.head);
        renderChrome();
        renderProviderAlertBanner();
        renderUsageStrip();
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
      showToast(`Control action failed: ${err.message}`, "error");
    }
  }

  // --------------------------------------------------------------------------
  // Inline Title Rename
  // --------------------------------------------------------------------------
  function beginTitleEdit() {
    if (!app.snapshot?.state || !dom.swarmTitleBtn || !dom.swarmTitleInput) return;
    dom.swarmTitleBtn.hidden = true;
    dom.swarmTitleInput.hidden = false;
    dom.swarmTitleInput.value = app.snapshot.state.title || "";
    dom.swarmTitleInput.focus();
    dom.swarmTitleInput.select();
  }

  async function commitTitleEdit(save) {
    if (!dom.swarmTitleBtn || !dom.swarmTitleInput || dom.swarmTitleInput.hidden) return;
    const nextTitle = dom.swarmTitleInput.value.trim();
    const prevTitle = app.snapshot?.state?.title || "";
    dom.swarmTitleInput.hidden = true;
    dom.swarmTitleBtn.hidden = false;
    if (save && nextTitle && nextTitle !== prevTitle) {
      dom.swarmTitleText.textContent = nextTitle;
      await runControlAction("title", { title: nextTitle });
    }
  }

  // --------------------------------------------------------------------------
  // New Swarm Modal (Presets, Auto-Recommend, Editable Lineup)
  // --------------------------------------------------------------------------
  function openNewSwarmModal() {
    if (!dom.modal) return;
    app.lastFocusBeforeModal = document.activeElement;
    app.modalOpen = true;
    dom.modal.hidden = false;

    if (dom.recommendRationale) {
      dom.recommendRationale.hidden = true;
      dom.recommendRationale.textContent = "";
    }
    if (dom.newSwarmCwd && !dom.newSwarmCwd.value && app.snapshot?.state?.cwd) {
      dom.newSwarmCwd.value = app.snapshot.state.cwd;
    }
    if (dom.newSwarmCompactPacket) {
      dom.newSwarmCompactPacket.checked = true;
    }

    const defaultPattern =
      (app.meta.patterns || []).find((p) => p.id === "maker_breaker")?.id ||
      app.meta.patterns?.[0]?.id ||
      "custom";
    selectModalPreset(defaultPattern);
    renderModalPresets();

    requestAnimationFrame(() => dom.newSwarmTitle?.focus());
  }

  function closeNewSwarmModal() {
    if (!dom.modal) return;
    app.modalOpen = false;
    dom.modal.hidden = true;
    if (app.lastFocusBeforeModal && typeof app.lastFocusBeforeModal.focus === "function") {
      app.lastFocusBeforeModal.focus();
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
    const preset = (app.meta.patterns || []).find(
      (p) => p.id === patternId || p.key === patternId,
    );
    if (preset) {
      if (dom.newSwarmRounds) dom.newSwarmRounds.value = String(preset.max_rounds || 12);
      if (dom.newSwarmConcurrent)
        dom.newSwarmConcurrent.value = String(preset.max_concurrent || 3);
      app.modalLineup = (preset.members || []).map((m) => ({
        name: m.name || "worker",
        provider: m.provider || "codex",
        model: m.model || "gpt-6.2-sol",
        effort: m.effort || "",
        tier: m.tier || "",
        role: m.role || "worker",
        mode: m.mode === "read" ? "read" : "write",
        isolation: m.isolation === "worktree" ? "worktree" : "inherit",
        brief: m.brief || "",
      }));
    }
    renderModalPresets();
    renderModalLineup();
  }

  function renderModalLineup() {
    if (!dom.lineupList) return;
    if (dom.lineupCountBadge) {
      dom.lineupCountBadge.textContent = `(${app.modalLineup.length})`;
    }
    if (app.modalLineup.length === 0) {
      dom.lineupList.innerHTML =
        '<div class="hint-text">No workers configured. Click "+ Add Member" to add one.</div>';
      return;
    }

    dom.lineupList.innerHTML = app.modalLineup
      .map(
        (m, idx) => `<div class="lineup-row" data-lineup-idx="${idx}">
          <div class="lineup-row-top">
            <input type="text" class="text-input" data-field="name" value="${escapeHtml(m.name)}" placeholder="handle" aria-label="Member name" required />
            <select class="select-input" data-field="route" aria-label="Provider and model">
              ${buildCatalogOptionsHtml(m.provider, m.model, m.effort)}
            </select>
            <input type="text" class="text-input" data-field="role" value="${escapeHtml(m.role)}" placeholder="role" aria-label="Member role" />
            <select class="select-input" data-field="mode" aria-label="Access mode">
              <option value="write"${m.mode === "write" ? " selected" : ""}>write</option>
              <option value="read"${m.mode === "read" ? " selected" : ""}>read</option>
            </select>
            <select class="select-input" data-field="isolation" aria-label="Workspace isolation">
              <option value="inherit"${m.isolation === "inherit" ? " selected" : ""}>inherit</option>
              <option value="worktree"${m.isolation === "worktree" ? " selected" : ""}>worktree</option>
            </select>
            <button type="button" class="btn btn-icon" data-remove-lineup="${idx}" aria-label="Remove member ${escapeHtml(m.name)}" title="Remove member">×</button>
          </div>
          <input type="text" class="text-input lineup-brief-input" data-field="brief" value="${escapeHtml(m.brief)}" placeholder="Brief / role instructions..." aria-label="Member brief" />
        </div>`,
      )
      .join("");
  }

  async function handleAutoRecommend() {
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
      if (rec?.pattern) {
        app.selectedPatternId = rec.pattern;
        if (dom.newSwarmRounds && rec.max_rounds) {
          dom.newSwarmRounds.value = String(rec.max_rounds);
        }
        if (dom.newSwarmConcurrent && rec.max_concurrent) {
          dom.newSwarmConcurrent.value = String(rec.max_concurrent);
        }
        if (Array.isArray(rec.members) && rec.members.length > 0) {
          app.modalLineup = rec.members.map((m) => ({
            name: m.name || "worker",
            provider: m.provider || "codex",
            model: m.model || "gpt-6.2-sol",
            effort: m.effort || "",
            tier: m.tier || "",
            role: m.role || "worker",
            mode: m.mode === "read" ? "read" : "write",
            isolation: m.isolation === "worktree" ? "worktree" : "inherit",
            brief: m.brief || "",
          }));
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
    const title = dom.newSwarmTitle?.value.trim() || "";
    const goalLine = dom.newSwarmGoal?.value.trim() || "";
    const cwd = dom.newSwarmCwd?.value.trim() || "";
    const maxRounds = Math.max(1, Number(dom.newSwarmRounds?.value) || 12);
    const maxConcurrent = Math.max(1, Number(dom.newSwarmConcurrent?.value) || 3);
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

    const payload = {
      title,
      goal: { title, line: goalLine || title },
      task: goalLine || title,
      pattern: app.selectedPatternId || "custom",
      max_rounds: maxRounds,
      max_concurrent: maxConcurrent,
      useMock,
      auto_start: autoStart,
      compact_packets: compactPacket,
      members: app.modalLineup.map((m) => ({
        name: m.name.trim(),
        tier: useMock ? "sim" : (m.tier || undefined),
        provider: useMock ? "mock" : m.provider,
        model: useMock ? "mock-sim-1" : m.model,
        effort: m.effort || "",
        role: m.role.trim() || "worker",
        mode: m.mode === "read" ? "read" : "write",
        isolation: m.isolation === "worktree" ? "worktree" : "inherit",
        brief: m.brief.trim(),
      })),
    };
    if (cwd) payload.cwd = cwd;

    dom.modalLaunchBtn.disabled = true;
    try {
      const res = await apiFetch("./api/swarms", { method: "POST", body: payload });
      const swarm = res?.swarm;
      closeNewSwarmModal();
      dom.newSwarmTitle.value = "";
      dom.newSwarmGoal.value = "";
      showToast(`Launched "${swarm?.title || title}"`, "ok");
      await refreshSwarmList();
      if (swarm?.id) {
        await selectSwarm(swarm.id);
        switchTab("overview");
      }
    } catch (err) {
      showToast(`Failed to launch swarm: ${err.message}`, "error");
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

    // Inline editable title
    dom.swarmTitleBtn?.addEventListener("click", beginTitleEdit);
    dom.swarmTitleInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void commitTitleEdit(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        void commitTitleEdit(false);
      }
    });
    dom.swarmTitleInput?.addEventListener("blur", () => {
      void commitTitleEdit(true);
    });

    // Topbar actions
    dom.btnPauseResume?.addEventListener("click", () => {
      const act = dom.btnPauseResume.dataset.action || "pause";
      void runControlAction(act);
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
      const idx = TABS.indexOf(app.activeTab);
      if (idx === -1) return;
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
      else if (ev.key === "ArrowLeft")
        nextIdx = (idx - 1 + TABS.length) % TABS.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = TABS.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        switchTab(TABS[nextIdx], true);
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

    // Global delegated clicks inside main content (nav tabs, #seq jumps, control actions)
    $("main-content")?.addEventListener("click", (ev) => {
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
    });

    // Overview quick composer
    dom.overviewMentionChips?.addEventListener("click", (ev) => {
      const chip = ev.target.closest("[data-insert-mention]");
      if (chip) insertMentionInto(dom.overviewComposerInput, chip.dataset.insertMention);
    });
    dom.overviewComposerSend?.addEventListener("click", () => {
      void sendBoardMessage(
        dom.overviewComposerInput,
        "main",
        dom.overviewComposerSend,
      );
    });
    dom.overviewComposerInput?.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void sendBoardMessage(
          dom.overviewComposerInput,
          "main",
          dom.overviewComposerSend,
        );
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
      app.boardChannel = dom.boardChannelSelect.value;
      app.lastFilterSig = "";
      renderBoard(false);
    });
    dom.boardMemberFilters?.addEventListener("click", (ev) => {
      const chip = ev.target.closest("[data-filter-member]");
      if (!chip) return;
      const name = chip.dataset.filterMember;
      if (app.boardMemberFilters.has(name)) app.boardMemberFilters.delete(name);
      else app.boardMemberFilters.add(name);
      app.lastFilterSig = "";
      renderBoard(false);
    });
    dom.boardClearFilters?.addEventListener("click", () => {
      app.boardSearch = "";
      app.boardChannel = "";
      app.boardMemberFilters.clear();
      if (dom.boardSearch) dom.boardSearch.value = "";
      app.lastFilterSig = "";
      renderBoard(false);
    });
    dom.boardFollowBtn?.addEventListener("click", () => {
      setFollowLatest(!app.followLatest);
    });
    dom.boardFeed?.addEventListener("scroll", () => {
      const near = isFeedNearBottom();
      if (!near && app.followLatest) {
        app.followLatest = false;
        dom.boardFollowBtn?.setAttribute("aria-pressed", "false");
      } else if (near && !app.followLatest && app.unseenCount > 0) {
        app.unseenCount = 0;
      }
      updateJumpLatestPill();
    });
    dom.btnJumpLatest?.addEventListener("click", () => {
      setFollowLatest(true);
    });
    dom.boardFeed?.addEventListener("click", (ev) => {
      const citeBtn = ev.target.closest("[data-cite-seq]");
      if (citeBtn) {
        const seq = citeBtn.dataset.citeSeq;
        if (seq) {
          insertMentionInto(dom.boardComposerInput, `#${seq}`);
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
        renderBoard(false);
      }
    });

    // Board composer
    dom.boardMentionChips?.addEventListener("click", (ev) => {
      const chip = ev.target.closest("[data-insert-mention]");
      if (chip) insertMentionInto(dom.boardComposerInput, chip.dataset.insertMention);
    });
    dom.boardComposerSend?.addEventListener("click", () => {
      void sendBoardMessage(
        dom.boardComposerInput,
        app.boardChannel || "main",
        dom.boardComposerSend,
      );
    });
    dom.boardComposerInput?.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        void sendBoardMessage(
          dom.boardComposerInput,
          app.boardChannel || "main",
          dom.boardComposerSend,
        );
      }
    });

    // Members tab controls
    dom.toggleShowKilled?.addEventListener("change", () => {
      app.showKilled = Boolean(dom.toggleShowKilled.checked);
      renderMembers();
    });
    dom.btnToggleAddMember?.addEventListener("click", () => {
      app.addDrawerOpen = !app.addDrawerOpen;
      dom.addMemberDrawer.hidden = !app.addDrawerOpen;
      dom.btnToggleAddMember.setAttribute(
        "aria-expanded",
        app.addDrawerOpen ? "true" : "false",
      );
      if (app.addDrawerOpen) dom.addMemberName?.focus();
    });
    dom.btnCloseAddMember?.addEventListener("click", () => {
      app.addDrawerOpen = false;
      dom.addMemberDrawer.hidden = true;
      dom.btnToggleAddMember.setAttribute("aria-expanded", "false");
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
            },
          },
        );
        dom.addMemberName.value = "";
        dom.addMemberBrief.value = "";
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

      const toggleLogBtn = ev.target.closest("[data-toggle-log]");
      if (toggleLogBtn) {
        const name = toggleLogBtn.dataset.toggleLog;
        if (app.expandedLogs.has(name)) app.expandedLogs.delete(name);
        else app.expandedLogs.add(name);
        renderMembers();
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
      if (killBtn && app.activeSwarmId) {
        const name = killBtn.dataset.killMember;
        if (!app.pendingKills.has(name)) {
          const timer = setTimeout(() => {
            app.pendingKills.delete(name);
            renderMembers();
          }, 4000);
          app.pendingKills.set(name, timer);
          renderMembers();
          return;
        }
        clearTimeout(app.pendingKills.get(name));
        app.pendingKills.delete(name);
        killBtn.disabled = true;
        try {
          await apiFetch(
            `./api/swarms/${encodeURIComponent(app.activeSwarmId)}/members/${encodeURIComponent(name)}`,
            { method: "PATCH", body: { action: "kill" } },
          );
          showToast(`Killed @${name}.`, "info");
        } catch (err) {
          showToast(`Failed to kill @${name}: ${err.message}`, "error");
        } finally {
          killBtn.disabled = false;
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
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && app.modalOpen) {
        closeNewSwarmModal();
      }
    });

    dom.presetGrid?.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-preset-id]");
      if (card) selectModalPreset(card.dataset.presetId);
    });
    dom.btnAutoRecommend?.addEventListener("click", () => void handleAutoRecommend());

    dom.btnAddLineupRow?.addEventListener("click", () => {
      const fallback = app.meta.catalog?.[0] || {
        provider: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        tier: "sol-high",
      };
      app.modalLineup.push({
        name: `worker-${app.modalLineup.length + 1}`,
        provider: fallback.provider,
        model: fallback.model,
        effort: fallback.effort || "",
        tier: fallback.tier || "",
        role: "worker",
        mode: "write",
        isolation: "inherit",
        brief: "",
      });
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
      const row = ev.target.closest("[data-lineup-idx]");
      if (!row) return;
      const idx = Number(row.dataset.lineupIdx);
      const entry = app.modalLineup[idx];
      if (!entry) return;
      const field = ev.target.dataset.field;
      if (field === "mode" || field === "isolation") {
        entry[field] = ev.target.value;
      } else if (field === "route") {
        try {
          const parsed = JSON.parse(ev.target.value);
          entry.provider = parsed.provider;
          entry.model = parsed.model;
          entry.effort = parsed.effort || "";
          entry.tier = parsed.tier || "";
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

    // Providers Management Drawer events
    dom.btnProviders?.addEventListener("click", openProvidersDrawer);
    dom.emptyBtnProviders?.addEventListener("click", openProvidersDrawer);
    dom.providersDrawerClose?.addEventListener("click", closeProvidersDrawer);
    dom.btnProvidersRefresh?.addEventListener("click", () => void loadProviders(true));
    dom.providersDrawer?.addEventListener("click", (ev) => {
      if (ev.target === dom.providersDrawer) closeProvidersDrawer();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && app.providersDrawerOpen) {
        closeProvidersDrawer();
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

    dom.providersConfiguredList?.addEventListener("click", (ev) => {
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
    const count = (app.configuredProviders || []).length;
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
    app.configuredProviders = normalizeConfiguredList(data.configured);
    app.providersConfigError = data.config_error ? String(data.config_error) : null;

    updateProvidersBadge();
    renderEmptyProviders();
    populateAddMemberRoutes();
    renderUsageStrip();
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
    if (!dom.providersDrawer) return;
    app.lastFocusBeforeDrawer = document.activeElement;
    app.providersDrawerOpen = true;
    dom.providersDrawer.hidden = false;
    renderProvidersDrawer();
    void loadProviders(false);
    requestAnimationFrame(() => dom.providersDrawerClose?.focus());
  }

  function closeProvidersDrawer() {
    if (!dom.providersDrawer) return;
    app.providersDrawerOpen = false;
    dom.providersDrawer.hidden = true;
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
        if (
          SECRET_VALUE_HINT_RE.test(apiKeyEnv) ||
          !SAFE_API_KEY_ENV_RE.test(apiKeyEnv)
        ) {
          setProviderFormError(
            "API Key Env Var must match CROSS_SWARM_PROVIDER_<NAME>_API_KEY (e.g. CROSS_SWARM_PROVIDER_BRUTAL_API_KEY), never a raw key or unrelated token.",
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
    if (!dom.providersDrawer) return;

    if (dom.providersConfigError) {
      if (app.providersConfigError) {
        dom.providersConfigError.hidden = false;
        dom.providersConfigError.innerHTML = `<div class="alert-content">
          <span class="alert-title">providers.json error</span>
          <span class="alert-detail">${escapeHtml(app.providersConfigError)}</span>
        </div>`;
      } else {
        dom.providersConfigError.hidden = true;
        dom.providersConfigError.innerHTML = "";
      }
    }

    const providers = app.meta.providers || {};
    const configuredIds = new Set(
      (app.configuredProviders || []).map((c) => String(c.id || "").toLowerCase()),
    );
    const catalogCounts = new Map();
    for (const c of app.meta.catalog || []) {
      const key = String(c.provider || "").toLowerCase();
      catalogCounts.set(key, (catalogCounts.get(key) || 0) + 1);
    }

    const builtinKeys = Object.keys(providers)
      .filter((k) => !configuredIds.has(k.toLowerCase()) || BUILTIN_PROVIDER_KEYS.has(k.toLowerCase()))
      .sort((a, b) => providerMeta(a).order - providerMeta(b).order || a.localeCompare(b));

    if (dom.providersBuiltinCount) {
      const ready = builtinKeys.filter((k) => providers[k]?.available).length;
      dom.providersBuiltinCount.textContent = `${ready}/${builtinKeys.length} ready`;
    }

    if (dom.providersBuiltinGrid) {
      dom.providersBuiltinGrid.innerHTML = builtinKeys.length
        ? builtinKeys
            .map((k) => {
              const probe = providers[k] || {};
              const info = providerMeta(k);
              const avail = Boolean(probe.available);
              const routes = catalogCounts.get(k.toLowerCase()) || 0;
              const detail = probe.bin || (avail ? "ready" : "not detected");
              return `<div class="provider-builtin-card" data-available="${avail ? "true" : "false"}">
                <div class="provider-builtin-top">
                  <span class="provider-builtin-name" title="${escapeHtml(info.label)}">
                    <span class="provider-dot" data-provider="${escapeHtml(k)}"${providerStyleAttr(k)}></span>
                    <span>${escapeHtml(info.label)}</span>
                  </span>
                  <span class="pill ${avail ? "pill-status-working" : "pill-status-waiting"}">${avail ? "ready" : "offline"}</span>
                </div>
                <div class="provider-builtin-meta" title="${escapeHtml(detail)}">${escapeHtml(detail)}</div>
                <div class="hint-text">${escapeHtml(String(routes))} model route${routes === 1 ? "" : "s"}</div>
              </div>`;
            })
            .join("")
        : '<div class="hint-text">No providers reported yet.</div>';
    }

    const configured = app.configuredProviders || [];
    if (dom.providersConfiguredCount) {
      dom.providersConfiguredCount.textContent = `${configured.length} custom`;
    }
    if (dom.providersConfiguredList) {
      if (configured.length === 0) {
        dom.providersConfiguredList.innerHTML = `<div class="card"><span class="hint-text">No custom providers configured yet. Pick a preset below (Brutal AI / Kimi K3, Ollama, LM Studio, OpenRouter, vLLM, or Custom CLI) to add one.</span></div>`;
      } else {
        dom.providersConfiguredList.innerHTML = configured
          .map((entry) => {
            const isCli = entry.type === "cli";
            const probe = providers[entry.id];
            const avail = probe ? Boolean(probe.available) : true;
            const confirmingDel = app.pendingProviderDeletes.has(entry.id);
            const isEditing = app.editingProviderId === entry.id;
            const isTesting = app.testingProviderIds.has(entry.id);
            const testRes = app.providerTestResults.get(entry.id);
            const detailLine = isCli
              ? `${entry.command || ""}${Array.isArray(entry.args) && entry.args.length ? " " + entry.args.join(" ") : ""} · mode:${entry.mode || "write"} (advisory)`
              : `${entry.base_url || ""}${entry.api_key_env ? ` · env:${entry.api_key_env}` : " · keyless"}`;
            const testResultHtml = testRes
              ? `<div class="provider-test-result" data-ok="${testRes.ok ? "true" : "false"}">${testRes.ok ? "✓ " : "✕ "}${escapeHtml(testRes.message)}</div>`
              : "";
            return `<div class="provider-config-card${isEditing ? " is-editing" : ""}">
              <div class="provider-config-info">
                <div class="provider-config-head">
                  <span class="provider-dot" data-provider="${escapeHtml(isCli ? "cli" : "openai")}"></span>
                  <span class="provider-config-title">${escapeHtml(entry.label || entry.id)}</span>
                  <span class="pill">${escapeHtml(entry.id)}</span>
                  <span class="pill pill-provider" data-provider="${escapeHtml(isCli ? "cli" : "openai")}">${isCli ? "CLI" : "OpenAI API"}</span>
                  ${probe ? `<span class="pill ${avail ? "pill-status-working" : "pill-status-paused"}">${avail ? "ready" : "check env/bin"}</span>` : ""}
                </div>
                <div class="provider-config-detail">model: ${escapeHtml(entry.model || "default")}</div>
                <div class="provider-config-detail">${escapeHtml(detailLine)}</div>
                ${testResultHtml}
              </div>
              <div class="provider-config-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-test-provider="${escapeHtml(entry.id)}"${isTesting ? " disabled" : ""}>${isTesting ? "Testing…" : "Test"}</button>
                <button type="button" class="btn btn-secondary btn-sm" data-edit-provider="${escapeHtml(entry.id)}">Edit</button>
                <button type="button" class="btn btn-danger btn-sm" data-delete-provider="${escapeHtml(entry.id)}">${confirmingDel ? "Confirm?" : "Delete"}</button>
              </div>
            </div>`;
          })
          .join("");
      }
    }
  }

  // --------------------------------------------------------------------------
  // Bootstrap
  // --------------------------------------------------------------------------
  async function init() {
    initTheme();
    bindEvents();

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
