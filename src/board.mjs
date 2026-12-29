import { randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { withSwarmLockSync } from './swarm_lock.mjs';

const NON_STOP_TAGS = new Set(['checkpoint', 'stall', 'blocked', 'alert', 'brief', 'failover', 'question']);
const STOP_TAGS = new Set(['done', 'pass_clean']);
const ALL_CONTROL_TAGS = new Set([...NON_STOP_TAGS, ...STOP_TAGS]);
const RENAME_RETRY_CODES = new Set(['EACCES', 'EBUSY', 'EEXIST', 'EPERM']);

export function defaultHome() {
  return process.env.CROSS_SWARM_HOME || path.join(homedir(), '.cross-swarm');
}

export function safePathSegment(value, label = 'swarmId') {
  if (typeof value !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(value)
      || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)) {
    throw new TypeError(`Invalid ${label}: expected a safe path segment`);
  }
  return value;
}

/**
 * Strip fenced code blocks and inline backtick spans so quoted code/instructions
 * never accidentally trigger [done] / [pass_clean] control tags.
 */
export function stripCodeSpans(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
}

/**
 * Prepare text for @mention extraction:
 *  1. Strip fenced code blocks (```...```) completely.
 *  2. Unwrap single-backtick inline code spans that wrap ONLY a member or channel handle
 *     (e.g. `@sol-code-tests` or `@#review`), so peers formatting handles in code spans still
 *     wake recipients and populate graph edges. Never triggers `@all` from backticks.
 *  3. Strip all remaining inline code spans (e.g. `npm install @scope/pkg`, `[done]`).
 */
export function stripCodeForMentions(text, memberNames = null, channelNames = null) {
  const memberSet = memberNames
    ? new Set(memberNames.map((n) => String(n).toLowerCase()))
    : null;
  const channelSet = channelNames
    ? new Set(channelNames.map((n) => String(n).toLowerCase()))
    : null;
  const noFenced = String(text ?? '').replace(/```[\s\S]*?```/g, ' ');
  const unwrapped = noFenced.replace(
    /(?<!`)`\s*@(#?)([\w-]+)\s*`(?!`)/g,
    (_full, hash, token) => {
      const low = token.toLowerCase();
      if (hash) {
        if (!channelSet || channelSet.has(low)) return ` @#${token} `;
        return ' ';
      }
      if (low === 'all') return ' ';
      if (!memberSet || memberSet.has(low)) return ` @${token} `;
      return ' ';
    },
  );
  return unwrapped.replace(/`[^`\n]+`/g, ' ');
}

/**
 * Determine whether a message carries an intentional stop directive ([done] / [pass_clean]).
 * Matches ONLY:
 *   1. Explicit structured `tags` passed by caller (e.g. ['done'] or ['pass_clean']), OR
 *   2. A trailing or standalone stop tag on the final non-empty line (outside code spans/quotes),
 *      excluding obvious negative/instructional phrasing ("do not emit [done]", "close with [done]").
 */
export function extractStopDirective(text, explicitTags = []) {
  const found = new Set();
  for (const tag of Array.isArray(explicitTags) ? explicitTags : []) {
    const low = String(tag || '').toLowerCase().trim();
    if (STOP_TAGS.has(low)) found.add(low);
  }

  const cleaned = stripCodeSpans(text);
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? '';

  // Reject instructional or negated mentions on the final line.
  const instructional = /\b(?:do\s+not|don't|never|avoid|without|close\s+with|end\s+with|sign\s+off\s+with|emit|tag\s+with|wrap)\b/i;
  if (lastLine && !instructional.test(lastLine)) {
    // Allow standalone tag line (`[done]`, `[pass_clean] [done]`) or trailing tag(s) at end of final line.
    const trailingMatch = /((?:\s*\[(?:done|pass_clean)\])+)\s*[.!]?$/i.exec(lastLine);
    if (trailingMatch) {
      for (const [, token] of trailingMatch[1].matchAll(/\[(done|pass_clean)\]/gi)) {
        found.add(token.toLowerCase());
      }
    }
  }

  const tags = [...found];
  return { stop: tags.length > 0, tags };
}

export function isNoopReply(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return false;
  return /^\[(?:noop|skip)\](?:\s*[:—-]\s*[^\r\n]{0,160})?$/i.test(trimmed);
}

export function extractMentions(text, memberNames, channelNames = [], { excludeAgent = null } = {}) {
  const members = new Map(memberNames.map((name) => [name.toLowerCase(), name]));
  const channels = new Map(channelNames.map((name) => [name.toLowerCase(), name]));
  const excludedLower = excludeAgent ? String(excludeAgent).toLowerCase() : null;
  const mentions = new Set();
  const channelMentions = new Set();
  const tags = new Set();
  let all = false;

  const mentionText = stripCodeForMentions(text, memberNames, channelNames);
  const cleaned = stripCodeSpans(text);

  for (const [, channel, token] of mentionText.matchAll(/(?<![\p{L}\p{N}\p{M}\p{Pc}@])@(#?)([\w-]+)(?![\p{L}\p{N}\p{M}\p{Pc}-])/gu)) {
    const name = token.toLowerCase();
    if (channel) {
      if (channels.has(name)) channelMentions.add(channels.get(name));
    } else if (name === 'all') {
      all = true;
    } else if (members.has(name) && name !== excludedLower) {
      mentions.add(members.get(name));
    }
  }

  // Non-stop tags may appear anywhere outside code spans; stop tags only count via extractStopDirective.
  for (const [, token] of cleaned.matchAll(/\[([a-z_]+)\]/gi)) {
    const tag = token.toLowerCase();
    if (NON_STOP_TAGS.has(tag)) tags.add(tag);
  }
  const stopInfo = extractStopDirective(text);
  for (const tag of stopInfo.tags) {
    if (ALL_CONTROL_TAGS.has(tag)) tags.add(tag);
  }

  return { mentions: [...mentions], all, channelMentions: [...channelMentions], tags: [...tags] };
}

function readFile(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function parseLog(contents) {
  const entries = [];
  for (const line of (contents ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A crash can leave a partial JSONL record. Preserve it and read the intact records.
    }
  }
  return entries;
}

function fileNeedsLeadingNewline(file) {
  try {
    const size = statSync(file).size;
    if (size <= 0) return false;
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(1);
      readSync(fd, buf, 0, 1, size - 1);
      return buf[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function appendRecord(file, record, contents = null) {
  const needsNewline = contents !== null
    ? Boolean(contents && !contents.endsWith('\n'))
    : fileNeedsLeadingNewline(file);
  const separator = needsNewline ? '\n' : '';
  appendFileSync(file, `${separator}${JSON.stringify(record)}\n`, 'utf8');
}

export function renameWithRetry(source, destination) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const delay of [5, 10, 20, 40, 80, 160, 0]) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !delay || !RENAME_RETRY_CODES.has(error.code)) throw error;
      Atomics.wait(pause, 0, 0, delay);
    }
  }
}

function memberState(name, spec) {
  return {
    provider: '', model: '', effort: '', role: 'worker', mode: 'write', status: 'waiting',
    activity: '', activity_log: [], session_id: null, cwd: '', worktree: null, branch: null,
    channels: ['main'], last_read_seq: 0, turns: 0, board_turns: 0, provider_steps: 0,
    posts: 0, errors: 0, last_error: '', last_error_code: '', wall_ms: 0, killed: false,
    failover: null, provider_usage: {},
    ...spec,
    name,
    tokens: { input: 0, cache_read: 0, output: 0, ...spec.tokens },
  };
}

export class SwarmStore {
  constructor(homeDir = defaultHome()) {
    this.homeDir = path.resolve(homeDir);
    this.swarmsDir = path.join(this.homeDir, 'swarms');
  }

  #directory(swarmId) {
    const segment = safePathSegment(swarmId);
    const directory = path.join(this.swarmsDir, segment);
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new TypeError('Invalid swarmId: swarm directory cannot be a symbolic link');
      }
      const rootReal = realpathSync.native(this.swarmsDir);
      const dirReal = realpathSync.native(directory);
      const relative = path.relative(rootReal, dirReal);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new TypeError('Invalid swarmId: swarm directory resolves outside swarms root');
      }
    }
    return directory;
  }

  #logFile(swarmId, filename) {
    return path.join(this.#directory(swarmId), filename);
  }

  listSwarms() {
    let ids;
    try {
      ids = readdirSync(this.swarmsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const swarms = [];
    for (const entry of ids) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      let state;
      try {
        safePathSegment(entry.name);
        state = this.loadMembers(entry.name);
      } catch {
        continue;
      }
      if (!state) continue;
      const { id, title, status, pattern, cwd, created_at, updated_at } = state;
      const postCount = typeof state.post_count === 'number'
        ? state.post_count
        : this.readBoard(entry.name, { limit: 0 }).head;
      const activeAlerts = Array.isArray(state.alerts)
        ? state.alerts.filter((a) => !a.acknowledged).length
        : 0;
      swarms.push({
        id, title, status, pattern, cwd, created_at, updated_at,
        phase: state.phase ?? null,
        bakeoff: Boolean(state.bakeoff),
        member_count: Object.keys(state.members).length,
        post_count: postCount,
        alert_count: activeAlerts,
      });
    }
    return swarms.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  createSwarm({
    id = `sw-${randomUUID()}`, title, goal, pattern = 'custom', cwd, status = 'running',
    max_rounds = 12, max_concurrent = 3, failover_policy = 'auto',
    turn_timeout_ms = null, inactivity_timeout_ms = null,
    budget_tokens = null, synthesizer_debounce_ms = null, compact_packets = true,
    threads = [], members = {}, phase, bakeoff, base_sha, bakeoff_evidence_fingerprint, create_idempotency_key,
  }) {
    const directory = this.#directory(id);
    const now = new Date().toISOString();
    const coordinator = { provider: 'human', model: 'user', role: 'coordinator', mode: 'read' };
    const memberEntries = Array.isArray(members)
      ? members.map((spec) => [spec.name, spec])
      : Object.entries(members);
    const memberMap = new Map([['coordinator', memberState('coordinator', coordinator)]]);
    for (const [name, spec] of memberEntries) {
      memberMap.set(name, memberState(name, name === 'coordinator' ? { ...coordinator, ...spec } : spec));
    }
    const state = {
      id, title, goal: goal ?? { title, line: '' }, pattern, cwd, status,
      created_at: now, updated_at: now, max_rounds, max_concurrent, paused: false,
      failover_policy,
      ...(phase && { phase }),
      ...(bakeoff && { bakeoff, base_sha, bakeoff_evidence_fingerprint }),
      ...(create_idempotency_key && { create_idempotency_key }),
      ...(compact_packets !== false ? { compact_packets: true, compact_packet: true } : { compact_packets: false, compact_packet: false }),
      ...(turn_timeout_ms ? { turn_timeout_ms } : {}),
      ...(inactivity_timeout_ms ? { inactivity_timeout_ms } : {}),
      ...(budget_tokens ? { budget_tokens } : {}),
      ...(synthesizer_debounce_ms !== null && synthesizer_debounce_ms !== undefined
        ? { synthesizer_debounce_ms }
        : {}),
      post_count: 0,
      alerts: [],
      open_questions: [],
      channels: { main: { topic: 'Whole-swarm coordination', archived: false } },
      threads, members: Object.fromEntries(memberMap),
    };
    mkdirSync(this.swarmsDir, { recursive: true });
    mkdirSync(directory);
    this.saveMembers(id, state);
    return state;
  }

  loadMembers(swarmId) {
    const contents = readFile(this.#logFile(swarmId, 'members.json'));
    return contents === null ? null : JSON.parse(contents);
  }

  saveMembers(swarmId, state) {
    const filename = this.#logFile(swarmId, 'members.json');
    const temporary = `${filename}.${randomUUID()}.tmp`;
    const contents = `${JSON.stringify(state, null, 2)}\n`;
    try {
      writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx' });
      renameWithRetry(temporary, filename);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  appendMessage(swarmId, options) {
    return withSwarmLockSync(this.homeDir, safePathSegment(swarmId), () => this.#appendMessage(swarmId, options));
  }

  #appendMessage(swarmId, { agent, text, channel = 'main', tags = [], reply_to = null, idempotencyKey = null, reportReplay = false }) {
    const state = this.loadMembers(swarmId);
    if (!state) throw new Error(`Unknown swarm: ${swarmId}`);
    const filename = this.#logFile(swarmId, 'board.jsonl');
    const contents = readFile(filename);
    const existing = parseLog(contents);
    if (idempotencyKey) {
      const duplicate = existing.find((entry) => entry.idempotency_key === idempotencyKey);
      if (duplicate) return reportReplay ? { message: duplicate, replayed: true } : duplicate;
    }
    const latest = existing.at(-1);
    const { mentions, all, channelMentions, tags: controlTags } =
      extractMentions(text, Object.keys(state.members), Object.keys(state.channels), { excludeAgent: agent });
    const explicitTags = Array.isArray(tags) ? tags.map((t) => String(t).toLowerCase()) : [];
    const message = {
      seq: (latest?.seq ?? 0) + 1, agent, channel, text, time: new Date().toISOString(),
      mentions, all, channel_mentions: channelMentions,
      tags: [...new Set([...controlTags, ...explicitTags])],
      ...(reply_to ? { reply_to } : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    };
    appendRecord(filename, message, contents);
    state.updated_at = message.time;
    state.post_count = message.seq;
    if (Object.hasOwn(state.members, agent)) {
      const sender = state.members[agent];
      sender.posts = (sender.posts ?? 0) + 1;
      if (state.phase && sender.provider !== 'human') {
        sender.delivered_seqs = [...new Set([...(sender.delivered_seqs || []), message.seq])];
      }
    }
    this.saveMembers(swarmId, state);
    return reportReplay ? { message, replayed: false } : message;
  }

  readBoardHead(swarmId) {
    const entries = parseLog(readFile(this.#logFile(swarmId, 'board.jsonl')));
    return entries.at(-1)?.seq ?? 0;
  }

  readBoardBefore(swarmId, maxSeq, count = 4, delivered = null, excludeAgent = null) {
    const entries = parseLog(readFile(this.#logFile(swarmId, 'board.jsonl')));
    const matching = entries.filter(
      (entry) => entry.seq <= maxSeq && entry.agent !== 'system' && entry.agent !== excludeAgent && (!delivered || delivered.has(entry.seq)),
    );
    return count > 0 ? matching.slice(-count) : [];
  }

  readBoard(swarmId, { since = 0, channel = null, limit = 500, tail = false, includePagination = false } = {}) {
    const entries = parseLog(readFile(this.#logFile(swarmId, 'board.jsonl')));
    const filtered = entries.filter(
      (entry) => entry.seq > since && (channel === null || entry.channel === channel),
    );
    const bounded = Math.max(0, limit);
    const has_more = bounded > 0 ? filtered.length > bounded : filtered.length > 0;
    const messages = bounded === 0
      ? []
      : tail && filtered.length > bounded
        ? filtered.slice(-bounded)
        : filtered.slice(0, bounded);
    if (includePagination) {
      const cursor = messages.length > 0 ? messages[messages.length - 1].seq : since;
      return {
        head: entries.at(-1)?.seq ?? 0,
        cursor,
        has_more,
        messages,
      };
    }
    return {
      head: entries.at(-1)?.seq ?? 0,
      messages,
    };
  }

  appendEvent(swarmId, event) {
    const record = { ...event, ts: event.ts ?? new Date().toISOString() };
    appendRecord(this.#logFile(swarmId, 'events.jsonl'), record);
    return record;
  }

  readEvents(swarmId, { limit = 200 } = {}) {
    const entries = parseLog(readFile(this.#logFile(swarmId, 'events.jsonl')));
    return limit > 0 ? entries.slice(-limit) : [];
  }
}

export function computeGraph(state, messages) {
  const nodes = Object.entries(state.members).map(([id, member]) => {
    const { activity_log, brief, provider_usage, ...slim } = member || {};
    return { ...slim, id, name: id };
  });
  const names = new Set(nodes.map(({ id }) => id));
  const edges = new Map();
  for (const message of messages) {
    if (!names.has(message.agent)) continue;
    const direct = new Set(message.mentions ?? []);
    const channels = new Set(message.channel_mentions ?? []);
    for (const node of nodes) {
      if (node.channels?.some((channel) => channels.has(channel))) direct.add(node.id);
    }
    const recipients = message.all ? names : direct;
    for (const to of recipients) {
      if (to === message.agent || !names.has(to)) continue;
      const key = JSON.stringify([message.agent, to]);
      const edge = edges.get(key) ?? { from: message.agent, to, count: 0, direct: 0, viaAll: 0 };
      edge.count++;
      if (direct.has(to)) edge.direct++;
      if (message.all) edge.viaAll++;
      edges.set(key, edge);
    }
  }
  return { nodes, edges: [...edges.values()] };
}

export function computeProviderTotals(state) {
  const totals = new Map();

  function ensureProvider(provider) {
    const existing = totals.get(provider);
    if (existing) return existing;
    const entry = {
      provider, members: 0, turns: 0, board_turns: 0, provider_steps: 0,
      input: 0, cache_read: 0, output: 0, non_cached: 0, wall_ms: 0,
    };
    totals.set(provider, entry);
    return entry;
  }

  for (const member of Object.values(state.members)) {
    const currentProvider = member.provider;
    const currentTotal = ensureProvider(currentProvider);
    currentTotal.members++;

    const usageMap = member.provider_usage && typeof member.provider_usage === 'object'
      ? Object.entries(member.provider_usage)
      : [];

    if (usageMap.length > 0) {
      for (const [prov, u] of usageMap) {
        const total = ensureProvider(prov);
        const input = Number(u.input) || 0;
        const cache_read = Number(u.cache_read) || 0;
        const output = Number(u.output) || 0;
        const boardTurns = Number(u.board_turns ?? u.turns) || 0;
        const steps = Number(u.provider_steps ?? u.turns) || 0;
        total.turns += boardTurns;
        total.board_turns += boardTurns;
        total.provider_steps += steps;
        total.input += input;
        total.cache_read += cache_read;
        total.output += output;
        total.non_cached += Math.max(0, input - cache_read);
        total.wall_ms += Number(u.wall_ms) || 0;
      }
    } else {
      const { turns = 0, board_turns, provider_steps, tokens = {}, wall_ms = 0 } = member;
      const { input = 0, cache_read = 0, output = 0 } = tokens;
      const bt = Number(board_turns ?? turns) || 0;
      currentTotal.turns += bt;
      currentTotal.board_turns += bt;
      currentTotal.provider_steps += Number(provider_steps ?? turns) || 0;
      currentTotal.input += input;
      currentTotal.cache_read += cache_read;
      currentTotal.output += output;
      currentTotal.non_cached += Math.max(0, input - cache_read);
      currentTotal.wall_ms += wall_ms;
    }
  }
  return Object.fromEntries(totals);
}
