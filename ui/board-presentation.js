export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function literalPattern(values, { prefix = "", allowUnderscores = false } = {}) {
  const escaped = [...values].sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const leading = allowUnderscores ? "(_*?)" : "";
  const trailing = allowUnderscores ? "(_*)" : "";
  return escaped.length
    ? new RegExp(`(?<![A-Za-z0-9_-])${prefix}${leading}(${escaped.join("|")})${trailing}(?![A-Za-z0-9_-])`, "gi")
    : null;
}

const invisibleInBlind = /[\u0000\p{Default_Ignorable_Code_Point}]/gu;

export function buildBlindIdentityMap(state, aliases = [], details = {}, memberAliases = new Map()) {
  const workers = Object.values(state?.members ?? {}).filter((member) =>
    member.name !== "coordinator" && member.provider !== "human");
  const toBlind = new Map();
  const toReal = new Map();
  const replacements = new Map();
  const replace = (value, label) => {
    if (typeof value !== "string") return;
    const visible = value.replace(invisibleInBlind, "");
    if (visible.trim()) {
      replacements.set(visible.toLowerCase(), label);
      replacements.set(visible.normalize("NFKC").toLowerCase(), label);
    }
  };

  if (!state?.bakeoff) {
    // Keep the stable ordering of existing sealed swarms without a Bake-Off manifest.
    const hash = (name) => {
      let value = 2166136261;
      for (const char of `${state?.id ?? ""}:${name}`) {
        value = Math.imul(value ^ char.charCodeAt(0), 16777619);
      }
      return value >>> 0;
    };
    const newWorkers = workers.filter(({ name }) => !memberAliases.has(name))
      .sort((a, b) => hash(a.name) - hash(b.name) || a.name.localeCompare(b.name));
    for (const { name } of newWorkers) {
      const index = memberAliases.size;
      memberAliases.set(name, `Candidate ${index < 26 ? String.fromCharCode(65 + index) : index + 1}`);
    }
    aliases = workers.map(({ name }) => ({ member: name, candidate: memberAliases.get(name) }));
  }
  const byMember = new Map(aliases.map((alias) => [alias.member, alias]));
  for (const worker of workers) {
    const { name, provider, model, branch, worktree, attempt_id, failover } = worker;
    const identity = byMember.get(name);
    if (identity) toReal.set(identity.candidate, name);
    for (const literal of [provider, model, branch, worktree, worktree?.replaceAll("\\", "/"),
      attempt_id, failover?.from_provider, failover?.from_model, ...(details[provider] ?? [])]) {
      if (literal !== "default") replace(literal, "[hidden]");
    }
  }
  for (const { name } of workers) {
    const alias = byMember.get(name)?.candidate ?? "Candidate";
    toBlind.set(name, alias);
    replace(name, alias);
  }
  const maskPattern = literalPattern(replacements.keys(), { allowUnderscores: true });
  const maskWords = (text) => maskPattern ? text.replace(maskPattern, (_, leading, identity, trailing) =>
    `${leading}${replacements.get(identity.toLowerCase())}${trailing}`) : text;
  const names = new Map([...toReal].map(([alias, name]) => [alias.toLowerCase(), name]));
  const mentionPattern = literalPattern(names.keys(), { prefix: "@" });
  const maskVisible = (text, channelLabels) => {
    if (!channelLabels?.size) return maskWords(text);
    const parts = [];
    let start = 0;
    for (const { 0: token, index } of text.matchAll(/#[A-Za-z0-9_-]+/g)) {
      const label = channelLabels.get(token.slice(1).toLowerCase());
      if (!label) continue;
      parts.push(maskWords(text.slice(start, index)), `#${label}`);
      start = index + token.length;
    }
    return parts.join("") + maskWords(text.slice(start));
  };
  return {
    toBlind,
    toReal,
    mask: (text, channelLabels) => {
      const visible = text.replace(invisibleInBlind, "");
      const masked = maskVisible(visible, channelLabels);
      const normalized = visible.normalize("NFKC");
      if (visible === normalized) return masked;
      const normalizedMasked = maskVisible(normalized, channelLabels);
      // Preserve the original spelling when normalization reveals no new identity.
      return normalizedMasked === normalized || normalizedMasked === masked.normalize("NFKC") ? masked : normalizedMasked;
    },
    unmaskMentions: (text) => mentionPattern ? text.replace(mentionPattern, (_, alias) => `@${names.get(alias.toLowerCase())}`) : text,
  };
}

export function getBoardChannels(state, messages, blindAliases) {
  const channels = new Set(["main", ...Object.keys(state?.channels ?? {})]);
  for (const msg of messages ?? []) channels.add(msg.channel || "main");
  return [...channels].sort((a, b) => a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b))
    .map((channel) => {
      if (!blindAliases || channel === "main") return { channel, label: channel };
      if (!blindAliases.has(channel)) blindAliases.set(channel, `channel-${blindAliases.size + 1}`);
      return { channel, label: blindAliases.get(channel) };
    });
}

export function getCandidatePresentation(verdict) {
  switch (verdict) {
    case "pass": return { label: "Passed", className: "pill-verdict-pass" };
    case "fail": return { label: "Failed", className: "pill-verdict-fail" };
    case "rejected_test_tamper": return { label: "Rejected · Protected files changed", className: "pill-verdict-tamper" };
    default: return { label: "Not run", className: "pill-verdict-pending" };
  }
}

const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const headingPattern = /^ {0,3}(#{1,4})(?: +|$)(.*)$/;
const rulePattern = /^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/;
const listPattern = /^ {0,3}(?:(\d{1,9})[.)]|[-+*])[ \t]+(.*)$/;
const quotePattern = /^ {0,3}> ?/;
const INLINE_PARSE_LIMIT = 4096;

function splitCells(line) {
  const text = line.trim();
  const closingByLength = new Map();
  const closingByStart = new Map();
  // Match whole backtick runs without rescanning the line for unmatched runs.
  for (const { 0: run, index } of [...text.matchAll(/`+/g)].reverse()) {
    const end = closingByLength.get(run.length);
    if (end !== undefined) closingByStart.set(index, end);
    closingByLength.set(run.length, index + run.length);
  }
  const cells = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && /[\\|`]/.test(text[i + 1] ?? "")) {
      i++;
    } else if (closingByStart.has(i)) {
      i = closingByStart.get(i) - 1;
    } else if (text[i] === "|") {
      if (i > 0) cells.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) cells.push(text.slice(start));
  return cells;
}

function renderInline(line, { validSeqs, mentions }, plain = false) {
    const literals = [];
    const encode = plain ? (value) => value : escapeHtml;
    // Shield code and escaped punctuation before any emphasis or citation pass.
    const source = line.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)|\\([\\`*_|>#@-])|\u0000/g,
      (match, fence, content, escaped) => {
        const safe = fence && !plain ? `<code class="inline-code">${escapeHtml(content)}</code>` : encode(content ?? escaped ?? match);
        return `\u0000${literals.push(safe) - 1}\u0000`;
      });
    const render = (text, depth) => {
      const tokens = depth < 8
        ? /\u0000(\d+)\u0000|(?<!\*)\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=\S)([^*]+?)(?<=\S)\*|(?<![\w@])@(?:#[\w-]+|Candidate (?:[A-Z]|\d+)\b|[\w-]+)|(?<![\w#/&])#(\d+)\b/g
        : /\u0000(\d+)\u0000/g;
      let html = "";
      let end = 0;
      for (const match of text.matchAll(tokens)) {
        const [token, literal, strong, emphasis, sequence] = match;
        html += encode(text.slice(end, match.index));
        if (literal !== undefined) {
          html += literals[Number(literal)];
        } else if (strong !== undefined) {
          const content = render(strong, depth + 1);
          html += plain ? content : `<strong>${content}</strong>`;
        } else if (emphasis !== undefined) {
          const content = render(emphasis, depth + 1);
          html += plain ? content : `<em>${content}</em>`;
        } else if (plain) {
          html += token;
        } else if (sequence && validSeqs.has(Number(sequence))) {
          const seq = Number(sequence);
          html += `<button type="button" class="seq-jump-pill" data-jump-seq="${seq}" aria-label="Jump to post #${seq}">#${seq}</button>`;
        } else if (token[0] === "@" && (token.startsWith("@#") || mentions.has(token.slice(1).toLowerCase()))) {
          html += `<span class="mention-pill">${escapeHtml(token)}</span>`;
        } else {
          html += escapeHtml(token);
        }
        end = match.index + token.length;
      }
      return html + encode(text.slice(end));
    };
    return render(source, 0);
}

function safeInline(line, options, plain = false) {
  const { mask } = options;
  if (line.length > INLINE_PARSE_LIMIT) {
    const text = mask ? mask(line) : line;
    return plain ? text : escapeHtml(text);
  }
  if (!mask) return renderInline(line, options, plain);
  // Escapes and emphasis can join pieces of an identity after parsing.
  const visible = renderInline(line, options, true);
  const masked = mask(visible);
  if (plain) return masked;
  if (masked === visible) return renderInline(line, options);
  const source = mask(line);
  if (source === line || source.length > INLINE_PARSE_LIMIT || renderInline(source, options, true) !== masked) {
    return escapeHtml(masked);
  }
  return renderInline(source, options);
}

export function formatMessagePreview(value, mask) {
  const text = String(value ?? "");
  return (mask ? text.replace(invisibleInBlind, "") : text).split(/\r\n?|\n/)
    .map((line) => safeInline(line.replace(/^(?: {0,3}(?:#{1,4} +|> ?|[-+*] +|\d+[.)] +))+/, ""), { mask }, true))
    .join(" ").replace(/\s+/g, " ").trim();
}

// This renderer emits only fixed markup. Each untrusted text leaf is escaped.
export function formatMessageBody(value, { validSeqs = new Set(), mentions = new Set(), mask } = {}) {
  const raw = String(value ?? "").replace(/\r\n?/g, "\n");
  const source = mask ? raw.replace(invisibleInBlind, "") : raw;
  const options = { validSeqs, mentions, mask };
  const inline = (line) => safeInline(line, options);
  const isTable = (lines, i) => {
    if (!lines[i]?.includes("|") || !lines[i + 1]?.includes("|")) return false;
    const separators = splitCells(lines[i + 1]);
    return separators.length > 0 && separators.every((cell) => /^ *:?-{3,}:? *$/.test(cell));
  };

  const block = (lines, depth = 0) => {
    if (depth >= 8) return `<p>${inline(lines.join("\n"))}</p>`;
    const beginsBlock = (i) => [fencePattern, headingPattern, rulePattern, listPattern, quotePattern]
      .some((pattern) => pattern.test(lines[i])) || isTable(lines, i);
    const html = [];
    for (let i = 0; i < lines.length;) {
      const line = lines[i++];
      if (!line.trim()) continue;
      const fence = line.match(fencePattern)?.[1];
      const heading = line.match(headingPattern);
      const list = line.match(listPattern);
      if (fence) {
        const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
        const code = [];
        while (i < lines.length && !closing.test(lines[i])) code.push(lines[i++]);
        if (i < lines.length) i++;
        const body = code.join("\n");
        html.push(`<div class="code-frame"><button type="button" class="btn btn-ghost btn-sm" data-copy-code>Copy<span class="sr-only"> code</span></button><pre class="code-block"><code>${escapeHtml(mask ? mask(body) : body)}</code></pre></div>`);
      } else if (heading) {
        const level = heading[1].length + 2;
        html.push(`<h${level}>${inline(heading[2].replace(/ +#+ *$/, ""))}</h${level}>`);
      } else if (rulePattern.test(line)) {
        html.push("<hr>");
      } else if (quotePattern.test(line)) {
        const quote = [line.replace(quotePattern, "")];
        while (i < lines.length && quotePattern.test(lines[i])) quote.push(lines[i++].replace(quotePattern, ""));
        html.push(`<blockquote>${block(quote, depth + 1)}</blockquote>`);
      } else if (isTable(lines, i - 1)) {
        const header = splitCells(line);
        i++;
        const makeRow = (cells, tag) => `<tr>${cells.map((cell) =>
          `<${tag}${tag === "th" ? ' scope="col"' : ""}>${inline(cell.trim())}</${tag}>`).join("")}</tr>`;
        const rows = [];
        while (lines[i]?.trim() && lines[i].includes("|") && !fencePattern.test(lines[i])) {
          rows.push(makeRow(splitCells(lines[i++]), "td"));
        }
        html.push(`<div class="msg-table-scroll" tabindex="0" role="region" aria-label="Message table"><table><thead>${makeRow(header, "th")}</thead><tbody>${rows.join("")}</tbody></table></div>`);
      } else if (list) {
        const tag = list[1] ? "ol" : "ul";
        const items = [`<li>${inline(list[2])}</li>`];
        let next;
        while ((next = lines[i]?.match(listPattern)) && Boolean(next[1]) === Boolean(list[1]) && !rulePattern.test(lines[i])) {
          items.push(`<li>${inline(next[2])}</li>`);
          i++;
        }
        const start = list[1] && Number(list[1]) !== 1 ? ` start="${Number(list[1])}"` : "";
        html.push(`<${tag}${start}>${items.join("")}</${tag}>`);
      } else {
        const paragraph = [inline(line)];
        while (lines[i]?.trim() && !beginsBlock(i)) paragraph.push(inline(lines[i++]));
        html.push(`<p>${paragraph.join("<br>")}</p>`);
      }
    }
    return html.join("");
  };
  return block(source.split("\n"));
}
