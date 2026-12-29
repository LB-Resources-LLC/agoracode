import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultHome } from './board.mjs';
import { executable, isFile, pathDirectories } from './executables.mjs';
import { runOpenAICompatible, testOpenAICompatible } from './openai_compatible.mjs';
import { readProviderConfig } from './provider_config.mjs';
import { codexMcpArgs, resolveWorkerMcp, withClaudeMcpConfig } from './worker_mcp.mjs';

const WINDOWS = process.platform === 'win32';
const PROJECT_DIR = fileURLToPath(new URL('../', import.meta.url));
const MAX_AGY_PROMPT_CHARS = 24_000;
export const AGY_PACKET_BUDGET = 21_000;
const MAX_PROVIDER_OUTPUT_CHARS = 4 * 1024 * 1024;
const TERMINATE_GRACE_MS = 4_000;
const FAILOVER_PROVIDERS = new Set(['agy', 'claude', 'codex']);

function route(provider, tier, label, model, effort, badgeColor, costTier = 'standard', costRank = 2) {
  return { provider, tier, label, model, effort, badgeColor, costTier, costRank };
}

export const PROVIDER_CATALOG = [
  route('agy', 'neon-high', 'Neon High', 'gemini-4-neon-high', 'high', '#32cbbc', 'high', 3),
  route('agy', 'neon-xhigh', 'Neon XHigh', 'gemini-4-neon-xhigh', 'xhigh', '#32cbbc', 'high', 3),
  route('agy', 'neon-medium', 'Neon Medium', 'gemini-4-neon-medium', 'medium', '#32cbbc', 'low', 1),
  route('agy', 'hydrogen', 'Hydrogen', 'gemini-4-hydrogen-medium', 'medium', '#32cbbc', 'low', 1),
  route('agy', 'opus-overflow', 'Opus Overflow', 'claude-opus-5-5-high', 'high', '#b498fa', 'premium', 4),
  route('codex', 'sol-high', 'Sol High', 'gpt-6.2-sol', 'high', '#eab85f', 'low', 1),
  route('codex', 'sol-xhigh', 'Sol XHigh', 'gpt-6.2-sol', 'xhigh', '#eab85f', 'standard', 2),
  route('codex', 'sol-max', 'Sol Max', 'gpt-6.2-sol', 'max', '#eab85f', 'standard', 2),
  route('codex', 'sol-medium', 'Sol Medium', 'gpt-6.2-sol', 'medium', '#eab85f', 'low', 1),
  route('codex', 'astra-high', 'Astra High', 'gpt-6.3-astra', 'high', '#6fa9fe', 'standard', 2),
  route('codex', 'astra-xhigh', 'Astra XHigh', 'gpt-6.3-astra', 'xhigh', '#6fa9fe', 'standard', 2),
  route('claude', 'sonnet-high', 'Sonnet High', 'claude-sonnet-5-5', 'high', '#fa9d93', 'high', 3),
  route('claude', 'opus-medium', 'Opus 5.6 Medium', 'claude-opus-5-6', 'medium', '#b498fa', 'high', 3),
  route('claude', 'opus-high', 'Opus 5.6 High', 'claude-opus-5-6', 'high', '#b498fa', 'premium', 4),
  route('claude', 'opus-xhigh', 'Opus 5.6 XHigh', 'claude-opus-5-6', 'xhigh', '#b498fa', 'premium', 4),
  route('claude', 'opus-max', 'Opus 5.6 Max', 'claude-opus-5-6', 'max', '#b498fa', 'premium', 5),
  route('claude', 'opus-low', 'Opus 5.6 Low', 'claude-opus-5-6', 'low', '#b498fa', 'high', 3),
  route('claude', 'fable-high', 'Fable High', 'claude-fable-5-2', 'high', '#cf98f7', 'premium', 5),
  route('claude', 'fable-xhigh', 'Fable XHigh', 'claude-fable-5-2', 'xhigh', '#cf98f7', 'premium', 5),
  route('grok', 'grok-4.7', 'Grok Build 4.7', 'grok-4.7', '', '#919bac'),
  route('gemini', 'gemini-cli', 'Gemini CLI (auto)', 'auto', '', '#74aaff'),
  route('opencode', 'opencode-default', 'OpenCode (default)', 'default', '', '#10b981', 'standard', 2),
  route('mock', 'sim', 'Mock Simulator', 'mock-sim-1', '', '#9ca9bf', 'free-sim', 0),
];

export function configuredCatalog(entries) {
  return entries.map((entry) => ({
    ...route(entry.id, `configured:${entry.id}`, entry.label, entry.model, '', '#8aa3cc', 'configured'),
    type: entry.type,
    mode: entry.type === 'openai' ? 'read' : entry.mode,
  }));
}

export function testConfiguredProvider(entry) {
  if (entry.type === 'openai') return testOpenAICompatible(entry);
  return executable(entry.command)
    ? { ok: true, message: 'The executable was found. It was not run.' }
    : { ok: false, message: 'Executable not found. Use a native executable or an absolute path.' };
}

export const PROVIDER_FIX_COMMANDS = {
  codex: 'codex login',
  claude: 'claude login',
  agy: 'agy login',
  grok: 'grok login',
  gemini: 'gemini',
  opencode: 'opencode auth login',
};

const FAILOVER_PREFERENCES = {
  'codex:astra-xhigh': ['neon-xhigh', 'neon-high', 'sonnet-high', 'opus-high', 'fable-high'],
  'codex:astra-high': ['neon-high', 'sonnet-high', 'neon-xhigh', 'opus-high', 'fable-high'],
  'codex:sol-max': ['neon-xhigh', 'neon-high', 'sonnet-high', 'opus-high', 'fable-high'],
  'codex:sol-xhigh': ['neon-high', 'sonnet-high', 'neon-xhigh', 'opus-high', 'fable-high'],
  'codex:sol-high': ['neon-high', 'sonnet-high', 'opus-high', 'fable-high'],
  'codex:sol-medium': ['neon-medium', 'hydrogen', 'sonnet-high', 'neon-high'],
  'claude:sonnet-high': ['sol-xhigh', 'astra-high', 'neon-high', 'sol-high'],
  'claude:opus-low': ['sol-xhigh', 'astra-high', 'neon-high', 'opus-overflow'],
  'claude:opus-medium': ['astra-high', 'neon-high', 'sol-xhigh', 'opus-overflow'],
  'claude:opus-high': ['opus-overflow', 'astra-xhigh', 'neon-xhigh', 'sol-max'],
  'claude:opus-xhigh': ['astra-xhigh', 'neon-xhigh', 'opus-overflow', 'sol-max'],
  'claude:opus-max': ['astra-xhigh', 'neon-xhigh', 'sol-max', 'opus-overflow'],
  'claude:fable-high': ['astra-high', 'sol-xhigh', 'neon-high', 'astra-xhigh'],
  'claude:fable-xhigh': ['astra-xhigh', 'sol-max', 'neon-xhigh', 'opus-overflow'],
  'agy:neon-xhigh': ['astra-xhigh', 'astra-high', 'sol-max', 'sonnet-high', 'fable-high'],
  'agy:neon-high': ['astra-high', 'sol-xhigh', 'sol-high', 'sonnet-high', 'fable-high'],
  'agy:neon-medium': ['sol-medium', 'sol-high', 'sonnet-high'],
  'agy:hydrogen': ['sol-medium', 'sol-high', 'sonnet-high'],
  'agy:opus-overflow': ['opus-high', 'astra-xhigh', 'sonnet-high', 'fable-high'],
};

const adapters = new Map();
let probeCache = { key: '', at: 0, value: null };
const PROBE_CACHE_TTL_MS = 5_000;

export function registerProvider(name, adapter) {
  if (typeof adapter === 'function') adapter = { run: adapter };
  if (typeof name !== 'string' || !name || typeof adapter?.run !== 'function') {
    throw new TypeError('Expected a provider name and an adapter with a run function');
  }
  adapters.set(name, adapter);
  probeCache = { key: '', at: 0, value: null };
}

const EXCLUDED_ENV = new Set([
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'CODEX_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'GOOGLE_GENAI_USE_VERTEXAI',
  'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'DATABASE_URL', 'SSH_AUTH_SOCK',
]);

export function subscriptionEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => {
    const name = key.toUpperCase();
    return !EXCLUDED_ENV.has(name) && !name.startsWith('AWS_') && !/(?:^|_)API_?KEYS?(?:_|$)/.test(name);
  }));
}

export function isFailoverProvider(provider) {
  return FAILOVER_PROVIDERS.has(provider);
}

export function findCatalogEntry({ provider, model, effort, tier } = {}) {
  if (tier) {
    const byTier = PROVIDER_CATALOG.find((c) => c.tier === tier);
    if (byTier) return byTier;
  }
  if (provider && model && effort) {
    const exact = PROVIDER_CATALOG.find(
      (c) => c.provider === provider && c.model === model && c.effort === effort,
    );
    if (exact) return exact;
  }
  if (provider && model) {
    const byModel = PROVIDER_CATALOG.find((c) => c.provider === provider && c.model === model);
    if (byModel) return byModel;
  }
  if (model) {
    const byTierOrModel = PROVIDER_CATALOG.find((c) => c.tier === model || c.model === model);
    if (byTierOrModel) return byTierOrModel;
  }
  return null;
}

/**
 * Classify raw provider errors into actionable categories for alerting and auto-failover.
 */
export function classifyProviderError(provider, errorMessage = '', rc = 1) {
  const msg = String(errorMessage || '').trim();
  const fixCommand = PROVIDER_FIX_COMMANDS[provider] || `Re-authenticate ${provider} CLI`;

  if (!msg && rc === 0) {
    return {
      code: 'none',
      severity: 'info',
      retryable: false,
      failoverEligible: false,
      fixCommand: '',
      summary: '',
    };
  }

  if (/refresh\s+token\s+has\s+expired|access\s+token\s+could\s+not\s+be\s+refreshed|log\s+out\s+and\s+sign\s+in|not\s+(?:logged|signed)\s+in|authentication\s+required|unauthorized|invalid_grant|401\b|session\s+expired|please\s+login|re-?authenticate/i.test(msg)) {
    return {
      code: 'auth_expired',
      severity: 'critical',
      retryable: false,
      failoverEligible: true,
      fixCommand,
      summary: `${provider} authentication expired — run \`${fixCommand}\` to reconnect.`,
    };
  }

  if (/rate\s*limit|quota\s*(?:exceeded|exhausted|limit)|too\s+many\s+requests|429\b|usage\s+limit|capacity|overloaded|billing\s+limit|credit\s+balance/i.test(msg)) {
    return {
      code: 'quota_exhausted',
      severity: 'critical',
      retryable: false,
      failoverEligible: true,
      fixCommand: `Wait for ${provider} quota reset or check subscription limits`,
      summary: `${provider} hit quota/rate limits.`,
    };
  }

  if (/model\s+(?:is\s+not\s+supported|not\s+found|does\s+not\s+exist)|issue\s+with\s+the\s+selected\s+model|invalid\s+model\s+selection/i.test(msg)) {
    return {
      code: 'model_invalid',
      severity: 'warning',
      retryable: false,
      failoverEligible: true,
      fixCommand: `Select a supported model/tier for ${provider}`,
      summary: `${provider} rejected the configured model.`,
    };
  }

  if (/subscription\s+CLI\s+was\s+not\s+found|ENOENT|not\s+found|unknown\s+provider/i.test(msg)) {
    return {
      code: 'cli_missing',
      severity: 'critical',
      retryable: false,
      failoverEligible: true,
      fixCommand: `Install or add ${provider} CLI to PATH`,
      summary: `${provider} CLI binary is unavailable.`,
    };
  }

  if (/unexpected\s+argument|unknown\s+option|flag\s+needs\s+an\s+argument/i.test(msg)) {
    return {
      code: 'cli_arg_error',
      severity: 'critical',
      retryable: false,
      failoverEligible: false,
      fixCommand: `Check ${provider} CLI version compatibility in src/runners.mjs`,
      summary: `${provider} CLI rejected command arguments.`,
    };
  }

  if (/inactivity|timed\s+out/i.test(msg) || rc === 124) {
    return {
      code: 'timeout',
      severity: 'warning',
      retryable: true,
      failoverEligible: false,
      fixCommand: '',
      summary: `${provider} turn timed out.`,
    };
  }

  if (/cancelled|aborted/i.test(msg) || rc === 130) {
    return {
      code: 'cancelled',
      severity: 'info',
      retryable: false,
      failoverEligible: false,
      fixCommand: '',
      summary: `${provider} turn was cancelled.`,
    };
  }

  if (/empty\s+response/i.test(msg)) {
    return {
      code: 'empty_reply',
      severity: 'warning',
      retryable: true,
      failoverEligible: true,
      fixCommand: '',
      summary: `${provider} exited without returning a response.`,
    };
  }

  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network|socket\s+hang\s+up|502|503|504/i.test(msg)) {
    return {
      code: 'network_error',
      severity: 'warning',
      retryable: true,
      failoverEligible: true,
      fixCommand: `Check network connectivity for ${provider}`,
      summary: `${provider} encountered a network/upstream error.`,
    };
  }

  return {
    code: 'provider_error',
    severity: 'warning',
    retryable: false,
    failoverEligible: false,
    fixCommand: '',
    summary: msg.slice(0, 180) || `${provider} exited with code ${rc}`,
  };
}

/**
 * Pick the best equivalent-skill cross-provider fallback route.
 * Never picks mock unless the source was mock, and never picks an excluded provider.
 */
export function getFailoverRoute(
  { provider, model, effort, tier } = {},
  { availableProviders = null, excludedProviders = new Set() } = {},
) {
  if (!provider || provider === 'mock' || provider === 'human') return null;
  if (!adapters.has(provider)) return null;

  const excluded = new Set([...excludedProviders, provider]);
  const probed = availableProviders || probeProviders();
  const isAvailable = (prov) => {
    if (!isFailoverProvider(prov) || excluded.has(prov)) return false;
    const info = probed?.[prov];
    return Boolean(info?.available);
  };

  const sourceEntry = findCatalogEntry({ provider, model, effort, tier });
  const sourceRank = sourceEntry?.costRank ?? 2;
  const prefKey = sourceEntry ? `${sourceEntry.provider}:${sourceEntry.tier}` : '';
  const preferredTiers = FAILOVER_PREFERENCES[prefKey] || (
    provider === 'codex'
      ? ['neon-high', 'sonnet-high', 'opus-high', 'fable-high']
      : provider === 'claude'
        ? ['astra-high', 'sol-xhigh', 'neon-high', 'sol-high']
        : ['astra-high', 'sol-xhigh', 'sonnet-high', 'fable-high']
  );

  let chosen = null;
  for (const candidateTier of preferredTiers) {
    const entry = PROVIDER_CATALOG.find((c) => c.tier === candidateTier);
    if (entry && isAvailable(entry.provider)) {
      chosen = entry;
      break;
    }
  }

  if (!chosen) {
    chosen = PROVIDER_CATALOG.find((c) => isAvailable(c.provider) && c.costRank >= sourceRank)
      || PROVIDER_CATALOG.find((c) => isAvailable(c.provider));
  }
  if (!chosen) return null;

  const costDelta = chosen.costRank > sourceRank
    ? 'higher'
    : chosen.costRank < sourceRank
      ? 'lower'
      : 'same';

  return {
    ...chosen,
    costDelta,
    fromCostTier: sourceEntry?.costTier || 'standard',
  };
}

function findExecutable(name) {
  const override = process.env[`CROSS_SWARM_${name.toUpperCase()}_BIN`];
  return (override && executable(override)) || executable(name);
}

function geminiLauncher() {
  const override = process.env.CROSS_SWARM_GEMINI_BIN;
  if (override && path.isAbsolute(override) && /\.[cm]?js$/i.test(override) && isFile(override)) {
    return { bin: process.execPath, prefix: [override], display: override };
  }
  const bin = findExecutable('gemini');
  if (bin) return { bin, prefix: [], display: bin };
  if (!WINDOWS || override) return null;

  // The Windows npm launcher is a batch file. Run its installed Node entry point directly.
  const directories = pathDirectories();
  if (process.env.APPDATA) directories.push(path.join(process.env.APPDATA, 'npm'));
  for (const directory of directories) {
    const packageDir = path.join(directory, 'node_modules', '@google', 'gemini-cli');
    try {
      const { bin: manifestBin } = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
      const entry = typeof manifestBin === 'string' ? manifestBin : manifestBin?.gemini;
      if (typeof entry !== 'string') continue;
      const script = path.resolve(packageDir, entry);
      if (script.startsWith(`${packageDir}${path.sep}`) && isFile(script)) {
        return { bin: process.execPath, prefix: [script], display: script };
      }
    } catch { /* This directory does not contain a usable Gemini CLI installation. */ }
  }
  return null;
}

function findCodexScript() {
  const override = process.env.CROSS_SWARM_CODEX_JS;
  if (isFile(override)) return override;
  const directories = pathDirectories();
  if (process.env.APPDATA) directories.push(path.join(process.env.APPDATA, 'npm'));
  if (process.env.npm_config_prefix) directories.push(process.env.npm_config_prefix);
  for (const directory of directories) {
    const relative = path.join('node_modules', '@openai', 'codex', 'bin', 'codex.js');
    for (const candidate of [path.join(directory, relative), path.join(directory, '..', 'lib', relative)]) {
      if (isFile(candidate)) return candidate;
    }
    if (!WINDOWS) {
      try {
        const target = realpathSync(path.join(directory, 'codex'));
        if (path.basename(target) === 'codex.js') return target;
      } catch {
        // This PATH entry does not provide the JavaScript launcher.
      }
    }
  }
  return '';
}

const OPENCODE_BLOCKED_ENV_RE = /^(?:AWS_|GITHUB_|GH_|NPM_|DOCKER_|SSH_|PG|DATABASE_|ANTHROPIC_AUTH_TOKEN|OPENAI_BASE_URL|CODEX_BASE_URL)/;

export function opencodeDeclaredEnv(source = process.env, configPath = null) {
  const base = Object.fromEntries(
    Object.entries(subscriptionEnv(source)).filter(([key]) => !OPENCODE_BLOCKED_ENV_RE.test(key.toUpperCase())),
  );
  const candidates = configPath
    ? [configPath]
    : [
        source.XDG_CONFIG_HOME ? path.join(source.XDG_CONFIG_HOME, 'opencode', 'opencode.json') : '',
        path.join(homedir(), '.config', 'opencode', 'opencode.json'),
      ].filter(Boolean);
  for (const file of candidates) {
    if (!isFile(file)) continue;
    try {
      const cfg = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const providers = cfg?.providers && typeof cfg.providers === 'object' ? Object.values(cfg.providers) : [];
      for (const prov of providers) {
        const envNames = Array.isArray(prov?.env) ? prov.env : [];
        for (const name of envNames) {
          if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]{1,127}$/.test(name)) continue;
          if (OPENCODE_BLOCKED_ENV_RE.test(name)) continue;
          if (typeof source[name] === 'string' && source[name].trim()) {
            base[name] = source[name];
          }
        }
      }
      break;
    } catch {
      // Ignore malformed opencode.json; OpenCode CLI will report its own config error.
    }
  }
  return base;
}

function findOpenCodeBinary() {
  return (
    findExecutable('opencode')
    || executable(path.join(homedir(), '.opencode2', 'node_modules', '@opencode', 'cli', 'bin', 'opencode'))
    || executable(path.join(homedir(), '.opencode', 'bin', 'opencode'))
  );
}

export function probeProviders({ forceRefresh = false, configured = [] } = {}) {
  const envSig = [
    process.env.PATH ?? '',
    process.env.CROSS_SWARM_CODEX_JS ?? '',
    process.env.CROSS_SWARM_CODEX_BIN ?? '',
    process.env.CROSS_SWARM_CLAUDE_BIN ?? '',
    process.env.CROSS_SWARM_AGY_BIN ?? '',
    process.env.CROSS_SWARM_GROK_BIN ?? '',
    process.env.CROSS_SWARM_GEMINI_BIN ?? '',
    process.env.CROSS_SWARM_OPENCODE_BIN ?? '',
    [...adapters.keys()].join(','),
  ].join('|');
  const now = Date.now();
  if (forceRefresh || !probeCache.value || probeCache.key !== envSig || now - probeCache.at >= PROBE_CACHE_TTL_MS) {
    const value = Object.fromEntries([...adapters].map(([provider, adapter]) => {
      const probe = adapter.probe?.() ?? { available: true, bin: provider };
      if (typeof probe === 'string') return [provider, { available: Boolean(probe), bin: probe }];
      return [provider, probe];
    }));
    probeCache = { key: envSig, at: now, value };
  }
  const configuredProviders = Object.fromEntries(configured.filter(({ id }) => !adapters.has(id)).map((entry) => {
    const isApi = entry.type === 'openai';
    return [entry.id, {
      type: entry.type,
      available: isApi ? !entry.api_key_env || Boolean(process.env[entry.api_key_env]?.trim()) : Boolean(executable(entry.command)),
      bin: isApi ? '' : entry.command,
    }];
  }));
  return { ...probeCache.value, ...configuredProviders };
}

function emptyTokens() {
  return { input: 0, cache_read: 0, output: 0 };
}

function numeric(...choices) {
  return choices.find((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0) ?? 0;
}

function tokensFrom(provider, usage) {
  const cache_read = numeric(
    usage.cached_input_tokens,
    usage.cache_read_input_tokens,
    usage.cache_read_tokens,
    usage.cache_read,
    usage.cached_tokens,
    usage.cached,
    usage.cachedContentTokenCount,
  );
  let input = numeric(usage.input_tokens, usage.input, usage.prompt_tokens, usage.promptTokenCount);
  if ((provider === 'claude' || provider === 'grok') && usage.input_tokens !== undefined) {
    input += numeric(usage.cache_creation_input_tokens) + cache_read;
  } else if (
    provider === 'agy'
    && usage.input_tokens !== undefined
    && (usage.cache_read_tokens !== undefined || usage.cached_tokens !== undefined)
  ) {
    // AGY reports non-cached input_tokens separately from cache_read_tokens/cached_tokens.
    input += cache_read;
  }
  return { input, cache_read, output: numeric(usage.output_tokens, usage.output, usage.completion_tokens, usage.candidatesTokenCount) };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

function summarize(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
}

function toolSummary(name, input = {}) {
  if (!input || typeof input !== 'object') input = {};
  const target = input.command || input.cmd || input.file_path || input.absolute_path || input.path
    || input.dir_path || input.file || input.pattern || input.query || input.url;
  return [name || 'Tool', typeof target === 'string' ? target : ''].filter(Boolean).join(': ');
}

function errorText(value) {
  return typeof value === 'string' ? value : value?.message ?? value?.error?.message ?? '';
}

/** Interpret complete JSONL records from one provider turn. */
export function createStreamParser(provider, onActivity = () => {}) {
  let sessionId = null;
  let tokens = emptyTokens();
  const assistantUsage = new Map();
  const assistantTexts = new Map();
  let geminiText = '';
  let grokText = '';
  let streamedText = '';
  let finalText = '';
  const finalAnswers = [];
  let text = '';
  let turns = 1;
  let error = '';
  const reportedTools = new Map();
  const codexCompletedTools = new Set();
  let codexAnonTools = 0;

  function activity(kind, description) {
    const summary = summarize(description);
    if (summary) onActivity({ kind, summary });
  }

  function tool(id, description) {
    if (id && reportedTools.get(id) === description) return;
    if (id) reportedTools.set(id, description);
    activity('tool', description);
  }

  function recordError(message) {
    if (!message) return;
    error = message;
    activity('error', message);
  }

  function parseCodex(event) {
    switch (event.type) {
      case 'thread.started':
        sessionId = event.thread_id ?? sessionId;
        break;
      case 'turn.started':
        activity('status', 'Turn started');
        break;
      case 'turn.completed':
        tokens = tokensFrom(provider, event.usage ?? {});
        error = '';
        break;
      case 'turn.failed':
      case 'error':
        recordError(errorText(event.error ?? event.message) || 'Codex turn failed');
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = event.item ?? {};
        if (item.type === 'agent_message' && event.type === 'item.completed' && item.text) {
          if (item.phase === 'final_answer') {
            finalAnswers.push(item.text);
          }
          text = [text, item.text].filter(Boolean).join('\n\n');
          activity('text', item.text);
        } else if (item.type === 'reasoning') {
          activity('thinking', item.text || 'Reasoning');
        } else if (item.type === 'command_execution') {
          tool(item.id, toolSummary('Command', { command: item.command }));
          if (event.type === 'item.completed') {
            if (item.id) codexCompletedTools.add(item.id);
            else codexAnonTools++;
            turns = Math.max(turns, codexCompletedTools.size + codexAnonTools);
          }
        } else if (item.type === 'file_change') {
          const files = (item.changes ?? []).map((change) => change.path).filter(Boolean);
          tool(item.id, files.length ? `Editing ${files.join(', ')}` : 'Editing files');
          if (event.type === 'item.completed') {
            if (item.id) codexCompletedTools.add(item.id);
            else codexAnonTools++;
            turns = Math.max(turns, codexCompletedTools.size + codexAnonTools);
          }
        } else if (item.type === 'mcp_tool_call') {
          tool(item.id, toolSummary([item.server, item.tool].filter(Boolean).join('/'), item.arguments));
          if (event.type === 'item.completed') {
            if (item.id) codexCompletedTools.add(item.id);
            else codexAnonTools++;
            turns = Math.max(turns, codexCompletedTools.size + codexAnonTools);
          }
        } else if (item.type === 'web_search') {
          tool(item.id, toolSummary('Web search', { query: item.query }));
          if (event.type === 'item.completed') {
            if (item.id) codexCompletedTools.add(item.id);
            else codexAnonTools++;
            turns = Math.max(turns, codexCompletedTools.size + codexAnonTools);
          }
        }
        break;
      }
    }
  }

  function parseAgyNativeEvent(event) {
    sessionId = event.conversation_id
      ?? event.result?.conversation_id
      ?? event.step_update?.conversation_id
      ?? sessionId;

    switch (event.event) {
      case 'init':
        activity('status', 'Session ready');
        break;
      case 'step_update': {
        const su = event.step_update ?? {};
        const stepType = String(su.step_type || '').toLowerCase();
        if (stepType === 'agent_response') {
          if (typeof su.text_delta === 'string' && su.text_delta) {
            streamedText += su.text_delta;
            if (su.text_delta.trim()) activity('text', su.text_delta);
          }
          if (su.usage) {
            assistantUsage.set(`step:${su.step_index ?? assistantUsage.size}`, tokensFrom(provider, su.usage));
          }
        } else if (stepType.includes('think') || stepType.includes('reason')) {
          activity('thinking', su.thinking_delta || su.text_delta || 'Reasoning');
        } else if (su.tool_name || su.tool || stepType.includes('tool') || stepType.includes('command')) {
          const tName = su.tool_name || su.tool || su.tool_info?.name || su.step_type || 'Tool';
          const rawArgs = su.arguments ?? su.input ?? su.parameters ?? su.tool_info?.parameters ?? {};
          const normalizedArgs = {
            ...rawArgs,
            ...(rawArgs.Path ? { path: rawArgs.Path } : {}),
            ...(rawArgs.CommandLine ? { command: rawArgs.CommandLine } : {}),
            ...(rawArgs.Query ? { query: rawArgs.Query } : {}),
          };
          tool(
            su.tool_id ?? (su.step_index !== undefined ? `step:${su.step_index}` : undefined),
            toolSummary(tName, normalizedArgs),
          );
        }
        break;
      }
      case 'result': {
        const res = event.result ?? event;
        const usage = res.usage ?? res.stats?.usage ?? res.stats;
        if (usage) tokens = tokensFrom(provider, usage);
        turns = numeric(res.num_turns, res.stats?.num_turns, 1);
        const resp = contentText(res.response ?? res.result ?? res.text);
        if (resp) finalText = resp;
        const status = String(res.status || '').toLowerCase();
        if (
          res.is_error
          || status === 'error'
          || status === 'failed'
          || String(res.finished_reason || '').toLowerCase() === 'error'
          || Boolean(res.error)
        ) {
          recordError(errorText(res.error) || finalText || 'AGY turn failed');
        }
        break;
      }
      case 'error':
        recordError(errorText(event.error ?? event.message) || 'AGY turn failed');
        break;
    }
  }

  function parseContentBlock(block) {
    if (block.type === 'tool_use') tool(block.id, toolSummary(block.name, block.input));
    if (block.type === 'thinking') activity('thinking', block.thinking || 'Reasoning');
  }

  function finishTextSegment(segment) {
    if (!segment) return;
    streamedText = [streamedText, segment].filter(Boolean).join('\n\n');
    activity('text', segment);
  }

  function flushGeminiText() {
    finishTextSegment(geminiText);
    geminiText = '';
  }

  function flushGrokText() {
    finishTextSegment(grokText);
    grokText = '';
  }

  function parseGemini(event) {
    if (event.type === 'init') sessionId = event.session_id ?? sessionId;
    if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
      if (event.delta === true) geminiText += event.content;
      else {
        if (geminiText && !event.content.startsWith(geminiText)) flushGeminiText();
        geminiText = event.content;
        flushGeminiText();
      }
    }
    if (event.type === 'tool_use') {
      flushGeminiText();
      tool(event.tool_id, toolSummary(event.tool_name || 'Gemini tool', event.parameters));
    }
    if (event.type === 'result') {
      flushGeminiText();
      tokens = tokensFrom('gemini', event.stats ?? {});
      if (event.status === 'error' || event.error) recordError(errorText(event.error) || 'Gemini CLI turn failed');
    }
    if (event.type === 'error' && event.severity !== 'warning') recordError(errorText(event.message) || 'Gemini CLI turn failed');
  }

  function parseGrok(event) {
    sessionId = event.sessionId ?? event.session_id ?? sessionId;
    if (event.type === 'text' && typeof event.data === 'string') {
      grokText += event.data;
    }
    if (event.type === 'tool_call' || event.type === 'tool_use') {
      flushGrokText();
      tool(event.toolCallId ?? event.id, toolSummary(event.toolName || event.name || 'Grok tool', event.rawInput ?? event.arguments ?? event.input));
    }
    if (event.type === 'usage' && event.usage) {
      flushGrokText();
      assistantUsage.set(event.messageId || Symbol(), tokensFrom('grok', event.usage));
      turns = Math.max(turns, assistantUsage.size);
    }
    if (event.type === 'end' || event.type === 'result') {
      if (event.usage) tokens = tokensFrom('grok', event.usage);
      if (Number.isInteger(event.num_turns) && event.num_turns >= 0) turns = event.num_turns;
      if (typeof event.text === 'string') finalText = event.text;
      else if (typeof event.result === 'string') finalText = event.result;
      if (event.is_error || event.error || /^(?:error|cancelled|refusal)$/i.test(event.stopReason || '')) {
        recordError(errorText(event.error) || 'Grok CLI turn failed');
      }
    }
    if (event.type === 'error') {
      if (event.usage) tokens = tokensFrom('grok', event.usage);
      recordError(errorText(event.error ?? event.message ?? event.data) || 'Grok CLI turn failed');
    }
  }

  function parseOpenCode(event) {
    sessionId = event.sessionID ?? event.session_id ?? event.sessionId ?? sessionId;
    const part = event.part && typeof event.part === 'object' ? event.part : {};
    switch (event.type) {
      case 'step_start':
        activity('status', 'Step started');
        break;
      case 'text': {
        const chunk = typeof part.text === 'string' ? part.text : (typeof event.text === 'string' ? event.text : '');
        if (chunk) finishTextSegment(chunk);
        break;
      }
      case 'reasoning':
      case 'thinking':
        activity('thinking', part.text || event.text || 'Reasoning');
        break;
      case 'tool_use':
      case 'tool': {
        const tName = part.tool || part.name || event.tool || event.name || 'OpenCode tool';
        const tInput = part.state?.input ?? part.input ?? event.input ?? event.arguments ?? {};
        tool(part.callID ?? part.id ?? event.id, toolSummary(tName, tInput));
        break;
      }
      case 'step_finish': {
        const usage = part.tokens ?? event.tokens;
        if (usage && typeof usage === 'object') {
          const cacheRead = numeric(usage.cache?.read, usage.cache_read, usage.cached_tokens);
          const input = numeric(usage.input, usage.input_tokens) + cacheRead;
          const output = numeric(usage.output, usage.output_tokens);
          assistantUsage.set(part.id || Symbol(), { input, cache_read: cacheRead, output });
          turns = Math.max(turns, assistantUsage.size);
        }
        if (part.error || event.error) {
          recordError(errorText(part.error ?? event.error) || 'OpenCode CLI turn failed');
        }
        break;
      }
      case 'error':
        recordError(errorText(event.error ?? event.message ?? part.error) || 'OpenCode CLI turn failed');
        break;
      default:
        if (part.type === 'tool') {
          const tName = part.tool || part.name || 'OpenCode tool';
          const tInput = part.state?.input ?? part.input ?? {};
          tool(part.callID ?? part.id, toolSummary(tName, tInput));
        }
        break;
    }
  }

  function parseStreamJson(event) {
    // Handle native AGY stream-json format (`event.event` envelope).
    if (typeof event.event === 'string' && !event.type) {
      parseAgyNativeEvent(event);
      return;
    }

    sessionId = event.session_id ?? event.sessionId ?? event.conversation_id ?? event.session?.id ?? sessionId;
    switch (event.type) {
      case 'init':
      case 'session.started':
      case 'system':
        if (event.type !== 'system' || event.subtype === 'init') activity('status', 'Session ready');
        break;
      case 'assistant': {
        const message = event.message ?? event;
        const blocks = Array.isArray(message.content) ? message.content : [];
        for (const block of blocks) parseContentBlock(block);
        const reply = contentText(message.content);
        if (reply) {
          streamedText = '';
          const msgKey = message.id ?? Symbol();
          if (assistantTexts.get(msgKey) !== reply) {
            assistantTexts.set(msgKey, reply);
            text = [...assistantTexts.values()].join('\n\n');
            activity('text', reply);
          }
        }
        if (message.usage) {
          assistantUsage.set(message.id ?? Symbol(), tokensFrom(provider, message.usage));
        }
        break;
      }
      case 'stream_event': {
        const streamed = event.event ?? {};
        if (streamed.type === 'content_block_start' && streamed.content_block) {
          parseContentBlock(streamed.content_block);
        } else if (streamed.type === 'content_block_delta') {
          const delta = streamed.delta ?? {};
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            streamedText += delta.text;
            activity('text', delta.text);
          }
          if (delta.type === 'thinking_delta') activity('thinking', delta.thinking);
        }
        break;
      }
      case 'message': {
        const message = event.message ?? event;
        if (message.role !== 'assistant' && message.role !== 'model') break;
        const reply = contentText(message.content ?? message.text);
        if (reply) {
          text = message.delta || event.delta ? text + reply : [text, reply].filter(Boolean).join('\n\n');
          activity('text', reply);
        }
        break;
      }
      case 'tool_use':
      case 'tool_call':
        tool(event.tool_id ?? event.id, toolSummary(event.tool_name ?? event.name ?? event.tool,
          event.parameters ?? event.input ?? event.arguments));
        break;
      case 'thinking':
      case 'reasoning':
        activity('thinking', event.text ?? event.content ?? 'Reasoning');
        break;
      case 'result': {
        const usage = event.usage ?? event.stats?.usage ?? event.stats ?? event.usageMetadata;
        if (usage) tokens = tokensFrom(provider, usage);
        turns = numeric(event.num_turns, event.stats?.num_turns, 1);
        finalText = contentText(event.result ?? event.text ?? event.response?.text ?? event.response);
        if (event.is_error || ['error', 'failed'].includes(String(event.status || '').toLowerCase()) || event.subtype?.startsWith('error')) {
          recordError(errorText(event.error) || event.errors?.join('\n') || finalText || 'Provider turn failed');
        }
        break;
      }
      case 'error':
        recordError(errorText(event.error ?? event.message) || 'Provider turn failed');
        break;
    }
  }

  return {
    push(line) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      if (provider === 'codex') parseCodex(event);
      else if (provider === 'gemini') parseGemini(event);
      else if (provider === 'grok') parseGrok(event);
      else if (provider === 'opencode') parseOpenCode(event);
      else parseStreamJson(event);
    },
    result() {
      if (provider === 'gemini') flushGeminiText();
      if (provider === 'grok') flushGrokText();
      let effectiveTokens = tokens;
      if (assistantUsage.size && !Object.values(tokens).some(Boolean)) {
        effectiveTokens = emptyTokens();
        for (const usage of assistantUsage.values()) {
          for (const key of Object.keys(effectiveTokens)) effectiveTokens[key] += usage[key];
        }
      }
      const combinedText = [text, streamedText.trim()].filter(Boolean).join('\n\n');
      const codexFinal = finalAnswers.length ? finalAnswers.join('\n\n') : '';
      return {
        sessionId,
        tokens: effectiveTokens,
        turns,
        text: (finalText || codexFinal || combinedText).trim(),
        error,
      };
    },
  };
}

function terminateProcess(child) {
  if (!child.pid) return Promise.resolve();
  if (!WINDOWS) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve();
    };
    const guard = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish();
    }, TERMINATE_GRACE_MS);
    guard.unref?.();

    const systemRoot = process.env.SystemRoot;
    const taskkill = systemRoot ? path.join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.once('error', () => {
      try { child.kill(); } catch { /* ignore */ }
      finish();
    });
    killer.once('close', (code) => {
      if (code !== 0) {
        try { child.kill(); } catch { /* ignore */ }
      }
      finish();
    });
  });
}

function runCli({ provider, bin, args, cwd, env, stdin, signal, onActivity, onChunk, plain = false,
  maxOutput = MAX_PROVIDER_OUTPUT_CHARS, shell = false }) {
  return new Promise((resolve) => {
    const parser = plain ? null : createStreamParser(provider, onActivity);
    const child = spawn(bin, args, {
      cwd, env: { ...env, CROSS_SWARM_DEPTH: '1' }, shell,
      windowsHide: true, detached: !WINDOWS, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let remainder = '';
    let stderr = '';
    let spawnError = '';
    let outputLength = 0;
    let termination;
    let forceClose;
    let settled = false;

    const finalize = (rc) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceClose);
      signal.removeEventListener('abort', abort);
      if (remainder.trim()) parser?.push(remainder);
      const parsed = parser?.result() ?? { text: remainder.trim(), turns: 1 };
      const error = spawnError || parsed.error || (rc !== 0 ? stderr.trim() || `${provider} exited with code ${rc}` : '');
      resolve({ ...parsed, ok: rc === 0 && !error, rc: rc ?? 1, error });
    };

    const abort = () => {
      termination ??= terminateProcess(child);
      forceClose ??= setTimeout(() => finalize(130), TERMINATE_GRACE_MS + 500);
      forceClose.unref?.();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (termination) return;
      outputLength += chunk.length;
      if (outputLength > maxOutput) {
        spawnError = `${provider} output exceeded ${maxOutput} characters`;
        abort();
        return;
      }
      onChunk?.();
      if (plain) {
        remainder += chunk;
        return;
      }
      const lines = (remainder + chunk).split('\n');
      remainder = lines.pop();
      for (const line of lines) parser.push(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (termination) return;
      outputLength += chunk.length;
      if (outputLength > maxOutput) {
        spawnError = `${provider} output exceeded ${maxOutput} characters`;
        abort();
        return;
      }
      stderr = (stderr + chunk).slice(-8000);
    });
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && !signal.aborted) spawnError = error.message;
    });
    child.on('error', (error) => {
      spawnError = error.message;
      finalize(1);
    });
    child.stdin.end(stdin ?? '');

    child.once('close', async (rc) => {
      if (termination) await termination;
      finalize(rc);
    });
  });
}

const EVIDENCE_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'TERM']);
const EVIDENCE_TAIL_BYTES = 128 * 1024;

export async function runEvidenceCheck(command, { cwd, timeoutMs = 120_000, homeDir = defaultHome() }) {
  const start = performance.now();
  const { secretNames } = resolveWorkerMcp({ homeDir });
  const env = { NoDefaultCurrentDirectoryInExePath: '1', CROSS_SWARM_DEPTH: '1' };
  for (const [name, value] of Object.entries(process.env)) {
    const upper = name.toUpperCase();
    if (upper === 'PATH') continue;
    if (EVIDENCE_ENV.has(upper) && !secretNames.has(upper)) env[name] = value;
  }
  const safePath = pathDirectories(process.env).join(path.delimiter);
  if (safePath) env.PATH = safePath;
  const shell = WINDOWS ? process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/sh';
  if (!path.isAbsolute(shell)) throw new Error('Evidence shell must have an absolute path.');

  return new Promise((resolve) => {
    const child = spawn(command, [], { cwd, env, shell, detached: !WINDOWS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = Buffer.alloc(0);
    let settled = false;
    let timedOut = false;
    let groupKilled = false;
    const append = (chunk) => {
      tail = Buffer.concat([tail, chunk]).subarray(-EVIDENCE_TAIL_BYTES);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const killGroup = () => {
      if (WINDOWS || !child.pid || groupKilled) return;
      groupKilled = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    const finish = (code, error = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup();
      resolve({ verdict: code === 0 && !error ? 'pass' : 'fail', exit_code: code,
        wall_ms: Math.round(performance.now() - start), output: tail.toString('utf8'),
        error: error || (code !== 0 ? `Evidence check exited with code ${code}` : '') });
    };
    const timer = setTimeout(async () => {
      if (settled) return;
      timedOut = true;
      await terminateProcess(child);
      finish(124, 'Evidence check timed out');
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    // Descendants can keep the pipes open after the shell exits.
    child.once('exit', killGroup);
    child.once('error', (error) => finish(1, error.message));
    child.once('close', (code) => {
      if (!timedOut) finish(code ?? 1);
    });
  });
}

function unavailable(provider) {
  return { ok: false, rc: 1, turns: 0, error: `${provider} subscription CLI was not found` };
}

const codex = {
  probe: () => findCodexScript() || findExecutable('codex'),
  run(context) {
    const { cwd, effort, mode, model, prompt, sessionId } = context;
    const script = findCodexScript();
    const bin = script ? process.execPath : findExecutable('codex');
    if (!bin) return unavailable('codex');
    // Installed Codex CLI requires -C and -s on parent `exec` BEFORE `resume <sessionId>`.
    // The empty table alone merges with the user file. Keep auth/session storage but skip that file.
    const args = script ? [script, 'exec'] : ['exec'];
    if (cwd) args.push('-C', cwd);
    args.push('-s', mode === 'write' ? 'workspace-write' : 'read-only');
    if (sessionId) args.push('resume', sessionId);
    args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
    args.push(
      '-c', 'service_tier="default"',
      '-c', 'forced_login_method="chatgpt"',
      ...codexMcpArgs(context.mcpServers),
      '--json', '--skip-git-repo-check', '-',
    );
    return runCli({ ...context, bin, args, stdin: prompt });
  },
};

const claude = {
  probe: () => findExecutable('claude'),
  async run(context) {
    const { effort, mode, model, prompt, sessionId, mcpServers } = context;
    const bin = this.probe();
    if (!bin) return unavailable('claude');
    const args = ['-p', '--model', model];
    if (effort) args.push('--effort', effort);
    args.push('--output-format', 'stream-json', '--verbose', '--permission-mode', mode === 'write' ? 'acceptEdits' : 'plan',
      '--permission-prompts', 'none');
    args.push('--disallowedTools', 'Agent,Task', '--settings', '{"fastMode":false,"forceLoginMethod":"claudeai"}');
    if (sessionId) args.push('--resume', sessionId);
    return withClaudeMcpConfig(mode, mcpServers, (mcpArgs) => {
      context.signal.throwIfAborted();
      return runCli({ ...context, bin, args: [...args, ...mcpArgs], stdin: prompt });
    });
  },
};

export function windowsArgumentLength(value) {
  let length = value.length + 2;
  for (const [, slashes, quote] of value.matchAll(/(\\*)("|$)/g)) {
    length += slashes.length + (quote ? 1 : 0);
  }
  return length;
}

export function limitAgyPrompt(prompt, budget = MAX_AGY_PROMPT_CHARS) {
  const text = String(prompt || '');
  if (windowsArgumentLength(text) <= budget) return text;
  const prefixEnd = text.lastIndexOf('\n') + 1;
  if (text.startsWith('Cross-Swarm context packet v1.') && prefixEnd) {
    const prefix = text.slice(0, prefixEnd);
    const packet = JSON.parse(text.slice(prefixEnd));
    const render = () => prefix + JSON.stringify(packet);
    while (packet.posts.length > 2 && windowsArgumentLength(render()) > budget) {
      packet.posts.splice(1, 1);
      packet.omitted = (packet.omitted ?? 0) + 1;
    }
    while (windowsArgumentLength(render()) > budget) {
      const longest = packet.posts.reduce((best, row) => !best || row[3].length > best[3].length ? row : best, null);
      if (!longest?.[3].length) throw new Error('AgoraCode context packet metadata exceeds the agy argument budget.');
      longest[3] = longest[3].length > 64 ? `${longest[3].slice(0, Math.floor(longest[3].length / 2))} [truncated]` : '';
    }
    return render();
  }
  const marker = '\n\n[... middle omitted to stay within Windows CLI arg limit ...]\n\n';
  const clip = (length) => `${text.slice(0, length)}${marker}${text.slice(text.length - length)}`;
  let low = 0;
  let high = Math.floor(text.length / 2) + 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (windowsArgumentLength(clip(middle)) <= budget) low = middle;
    else high = middle;
  }
  if (windowsArgumentLength(clip(low)) > budget) throw new Error('agy argument budget is exhausted.');
  return clip(low);
}

const agy = {
  probe: () => findExecutable('agy'),
  run(context) {
    const { effort, mode, model, prompt, sessionId } = context;
    const bin = this.probe();
    if (!bin) return unavailable('agy');
    const args = ['--model', model];
    // Only pass --effort if the model ID does not already encode an effort suffix (e.g. -high).
    if (effort && !/-(?:none|low|medium|high|xhigh|max)$/i.test(String(model || ''))) {
      args.push('--effort', effort);
    }
    args.push(
      '--mode', mode === 'write' ? 'accept-edits' : 'plan',
      '--dangerously-skip-permissions',
      '--output-format', 'stream-json',
    );
    if (sessionId) args.push('--resume', sessionId);
    const occupied = [bin, ...args, '-p'].reduce((length, argument) => length + windowsArgumentLength(String(argument)) + 1, 0);
    const safePrompt = limitAgyPrompt(prompt, Math.min(MAX_AGY_PROMPT_CHARS, 32_766 - occupied));
    args.push('-p', safePrompt);
    return runCli({ ...context, bin, args });
  },
};

const gemini = {
  probe: () => geminiLauncher()?.display || '',
  run(context) {
    const launch = geminiLauncher();
    if (!launch) return unavailable('gemini');
    const { mode, model, prompt, sessionId } = context;
    const args = [...launch.prefix, '-p', '', '--output-format', 'stream-json', '--approval-mode', mode === 'write' ? 'auto_edit' : 'plan'];
    if (mode !== 'write') args.push('--policy', path.join(PROJECT_DIR, 'src', 'gemini-read.toml'));
    if (model && model !== 'auto') args.push(`--model=${model}`);
    if (sessionId) args.push(`--resume=${sessionId}`);
    // Gemini expands @path syntax even in headless prompts. Board text is literal input.
    const lastNewline = prompt.lastIndexOf('\n');
    const stdin = prompt.startsWith('Cross-Swarm context packet v1.')
      ? `${prompt.slice(0, lastNewline).replaceAll('@', '\\@')}\n${prompt.slice(lastNewline + 1).replaceAll('@', '\\u0040')}`
      : prompt.replaceAll('@', '\\@');
    return runCli({ ...context, bin: launch.bin, args, stdin });
  },
};

export function buildGrokArgs({ mode, model, effort, sessionId, promptFile }) {
  const args = ['--no-auto-update', '--verbatim', '--output-format', 'streaming-json', '--sandbox', 'enabled', '--no-memory',
    '--no-subagents', '--no-plan', '--disable-web-search', `--model=${model}`];
  if (mode === 'write') {
    args.push('--permission-mode', 'auto', '--allow', 'Edit', '--allow', 'Write');
  } else {
    args.push('--permission-mode', 'dontAsk', '--tools', 'read_file,list_dir,grep,glob', '--allow', 'Read', '--allow', 'Grep',
      '--disallowed-tools', 'search_tool,use_tool', '--deny', 'Bash', '--deny', 'Edit', '--deny', 'Write', '--deny', 'MCPTool(*)');
  }
  if (effort) args.push(`--effort=${effort}`);
  if (sessionId) args.push(`--resume=${sessionId}`);
  return [...args, '--prompt-file', promptFile];
}

const grok = {
  probe: () => findExecutable('grok') || executable(path.join(homedir(), '.grok', 'bin', 'grok')),
  async run(context) {
    const bin = this.probe();
    if (!bin) return unavailable('grok');
    const directory = await mkdtemp(path.join(tmpdir(), 'cross-swarm-grok-'));
    try {
      const file = path.join(directory, 'prompt.txt');
      await writeFile(file, context.prompt, { flag: 'wx', mode: 0o600 });
      context.signal.throwIfAborted();
      const args = buildGrokArgs({ ...context, promptFile: file });
      return await runCli({ ...context, bin, args });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
};

export function buildOpenCodeArgs({ mode, model, sessionId }) {
  const args = ['run', '--archived', '--format', 'json'];
  if (mode === 'write') {
    args.push('--agent', 'build', '--auto');
  } else {
    args.push('--agent', 'plan');
  }
  if (model && model !== 'default') {
    args.push('-m', model);
  }
  if (sessionId) {
    args.push('-s', sessionId);
  }
  return args;
}

const opencode = {
  probe: () => findOpenCodeBinary(),
  run(context) {
    const bin = this.probe();
    if (!bin) return unavailable('opencode');
    const args = buildOpenCodeArgs(context);
    return runCli({ ...context, bin, args, stdin: context.prompt });
  },
};

function runCustomCli(config, context) {
  if (config.mode === 'write' && context.mode !== 'write') {
    return { ok: false, rc: 1, error: 'This custom CLI requires a write member. Select a read-capable wrapper for review roles.' };
  }
  const bin = executable(config.command);
  if (!bin) return unavailable(config.id);
  const args = config.args.map((arg) => arg === '{model}' ? config.model : arg);
  return runCli({ ...context, bin, args, stdin: context.prompt, plain: true });
}

function mockReply(prompt, round, mode) {
  let promptBody = prompt.split(/\n\s*Board & Peer-to-Peer Instructions:/i)[0];
  if (prompt.startsWith('Cross-Swarm context packet v1.')) {
    const packet = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
    const [name, role] = packet.self;
    promptBody = [
      `You are ${name} (role: ${role})`, packet.peers.map(([peer]) => `@${peer}`).join(' '),
      'Unread Board Messages:', ...packet.posts.map(([, sender, , text]) => `@${sender} ${text}`),
    ].join('\n');
  }
  const unreadSection = promptBody.split(/\n\s*Unread Board Messages(?:[^\n]*):/i)[1] ?? promptBody;
  const identity = /(?:^|\n)\s*(?:you are|(?:member|name|self|identity)\s*[:=])\s+[`"']?@?([\w-]+)/i.exec(promptBody)?.[1];
  const candidates = [...promptBody.matchAll(/@([\w-]+)/g)].map((match) => match[1]);
  const names = candidates.filter((name) => !['all', 'name', 'member', 'peer', 'coordinator', identity?.toLowerCase()].includes(name.toLowerCase()));
  const breaker = /\brole\s*[:=]\s*[`"']?(breaker|reviewer)\b/i.test(promptBody)
    || /^(breaker|reviewer)$/i.test(identity ?? '') || mode !== 'write';
  const partnerRole = breaker ? '(?:maker|builder)' : '(?:breaker|reviewer)';
  const partner = names.find((name) => new RegExp(`(?:^|[-_])${partnerRole}(?:[-_].*)?$`, 'i').test(name))
    ?? [...names].reverse().find((name) => !/^(?:maker|builder|breaker|reviewer)$/i.test(name))
    ?? names.at(-1) ?? (breaker ? 'maker' : 'breaker');
  const address = `@${partner}`;

  if (breaker) {
    if (round > 1 || (/\[done\]/i.test(unreadSection) && /regression|verified|addressed/i.test(unreadSection))) {
      return `${address} I re-ran the regression for a repeated checkpoint and verified the saved state remains consistent. The full suite passes and I found no remaining blockers. [pass_clean]`;
    }
    return `${address} The main flow passes. I found one reproducible edge case: submitting the same checkpoint twice increments the progress counter twice. Please make the write idempotent and add a regression test that repeats the submission. [checkpoint]`;
  }
  if (round > 1) {
    return `${address} I made checkpoint submission idempotent and added a regression that submits the same checkpoint twice and checks the saved counter. The regression and the full unit suite pass. Please re-run the review. [done]`;
  }
  return `${address} I implemented checkpoint persistence in src/engine.mjs and verified the main flow with the unit suite. Please check repeated submissions and save/reload behavior before we close the task. [checkpoint]`;
}

const mock = {
  probe: () => 'builtin:mock',
  async run({ prompt, sessionId, signal, onActivity, mode }) {
    const previous = /^mock:([a-f0-9-]+):(\d+)$/i.exec(sessionId ?? '');
    const round = Number(previous?.[2] ?? 0) + 1;
    const id = previous?.[1] ?? randomUUID();
    const steps = mode === 'write'
      ? ['Reading T4_SPEC.md', 'Inspecting checkpoint handling', 'Editing src/engine.mjs', 'Running unit tests']
      : ['Reading T4_SPEC.md', 'Reviewing src/engine.mjs', 'Checking checkpoint edge cases', 'Running regression tests'];
    for (const [index, summary] of steps.entries()) {
      await delay(index === 0 ? 80 : 180, undefined, { signal });
      onActivity({ kind: 'tool', summary });
    }
    const text = mockReply(prompt, round, mode);
    const cache_read = previous ? 1536 : 0;
    return {
      ok: true, rc: 0, sessionId: `mock:${id}:${round}`, text, turns: 1,
      tokens: { input: 860 + cache_read + Math.ceil(prompt.length / 4), cache_read, output: 38 + Math.ceil(text.length / 4) },
    };
  },
};

for (const [name, adapter] of Object.entries({ codex, claude, agy, gemini, grok, opencode, mock })) registerProvider(name, adapter);

export async function runProviderTurn({
  provider, model, effort, mode = 'write', cwd, prompt, sessionId = null,
  timeoutMs = 900_000, inactivityTimeoutMs = 240_000, signal, onActivity = () => {}, homeDir = defaultHome(), allowMcp = [],
}) {
  const start = performance.now();
  const fallback = PROVIDER_CATALOG.find((r) => r.provider === provider);
  const adapter = adapters.get(provider);
  const controller = new AbortController();
  const abort = () => controller.abort('cancelled');

  const hardTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort('timeout'), timeoutMs)
    : null;
  hardTimeout?.unref?.();

  let inactivityTimer = null;
  const effectiveInactivityMs =
    Number.isFinite(inactivityTimeoutMs) && inactivityTimeoutMs > 0 && (!Number.isFinite(timeoutMs) || inactivityTimeoutMs < timeoutMs)
      ? inactivityTimeoutMs
      : null;

  const resetInactivity = () => {
    if (!effectiveInactivityMs || controller.signal.aborted) return;
    clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => controller.abort('inactivity_timeout'), effectiveInactivityMs);
    inactivityTimer.unref?.();
  };
  resetInactivity();

  const trackedActivity = (act) => {
    resetInactivity();
    onActivity(act);
  };

  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  let result;
  try {
    controller.signal.throwIfAborted();
    const { servers, secretNames } = resolveWorkerMcp({ provider, mode, allowMcp, homeDir });
    const baseEnv = provider === 'opencode' ? opencodeDeclaredEnv() : subscriptionEnv();
    const env = Object.fromEntries(Object.entries(baseEnv).filter(([name]) =>
      !secretNames.has(name.toUpperCase()) && name.toUpperCase() !== 'CROSS_SWARM_DEPTH'));
    const context = {
      provider, model: model ?? fallback?.model, effort: effort ?? fallback?.effort, mode, cwd,
      prompt, sessionId, signal: controller.signal, onActivity: trackedActivity, onChunk: resetInactivity,
      env: { ...env, CROSS_SWARM_DEPTH: '1' }, mcpServers: servers,
    };
    if (adapter) result = await adapter.run(context);
    else {
      const config = readProviderConfig(homeDir).find(({ id }) => id === provider);
      if (!config) result = { ok: false, rc: 1, error: `Unknown provider: ${provider}` };
      else if (config.type === 'openai') result = await runOpenAICompatible(config, context);
      else result = await runCustomCli(config, context);
    }
  } catch (error) {
    result = { ok: false, rc: 1, error: errorText(error) || String(error) };
  } finally {
    clearTimeout(hardTimeout);
    clearTimeout(inactivityTimer);
    signal?.removeEventListener('abort', abort);
  }

  if (controller.signal.aborted) {
    const reason = controller.signal.reason;
    const isHardTimeout = reason === 'timeout';
    const isInactivity = reason === 'inactivity_timeout';
    result = {
      ...result,
      ok: false,
      rc: (isHardTimeout || isInactivity) ? 124 : 130,
      error: isHardTimeout
        ? `Provider turn timed out after ${timeoutMs}ms`
        : isInactivity
          ? `Provider turn timed out after ${effectiveInactivityMs}ms of inactivity`
          : 'Provider turn cancelled',
    };
  } else if (result.ok && !String(result.text || '').trim()) {
    result = {
      ...result,
      ok: false,
      rc: result.rc || 1,
      error: `${provider} exited 0 with empty response (no assistant output captured)`,
    };
  }

  const finalError = result.error ?? '';
  const errorInfo = classifyProviderError(provider, finalError, result.rc ?? (result.ok ? 0 : 1));
  return {
    ok: Boolean(result.ok),
    rc: result.rc ?? (result.ok ? 0 : 1),
    sessionId: result.sessionId ?? sessionId,
    text: result.text ?? '',
    tokens: result.tokens ?? emptyTokens(),
    turns: result.turns ?? 0,
    wallMs: Math.round(performance.now() - start),
    error: finalError,
    errorCode: errorInfo.code,
    errorInfo,
  };
}
