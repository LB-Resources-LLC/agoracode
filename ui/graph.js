const { api, computeLayout, placeEdgeCountLabels } = (() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STYLE_ID = 'cross-swarm-graph-styles';
  const SPEEDS = [1, 2, 4];
  const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');

  const PROVIDER_THEMES = {
    agy: { dark: '#2dd4bf', light: '#0d9488', label: 'AGY' },
    gemini: { dark: '#38bdf8', light: '#0284c7', label: 'Gemini' },
    codex: { dark: '#f59e0b', light: '#d97706', label: 'Codex' },
    claude: { dark: '#a78bfa', light: '#7c3aed', label: 'Claude' },
    grok: { dark: '#fb7185', light: '#e11d48', label: 'Grok' },
    opencode: { dark: '#10b981', light: '#059669', label: 'OpenCode' },
    openai: { dark: '#818cf8', light: '#4f46e5', label: 'OpenAI API' },
    cli: { dark: '#4ade80', light: '#16a34a', label: 'Custom CLI' },
    human: { dark: null, light: null, label: 'Human' },
    mock: { dark: '#94a3b8', light: '#475569', label: 'Mock' },
    default: { dark: '#38bdf8', light: '#0284c7', label: 'Agent' },
  };

  const CUSTOM_ACCENTS_DARK = ['#818cf8', '#34d399', '#f472b6', '#fbbf24', '#38bdf8', '#c084fc'];
  const CUSTOM_ACCENTS_LIGHT = ['#4f46e5', '#059669', '#db2777', '#d97706', '#0284c7', '#7c3aed'];

  function hashProviderAccent(key, isLight) {
    let h = 0;
    for (let i = 0; i < key.length; i++) {
      h = ((h << 5) - h + key.charCodeAt(i)) | 0;
    }
    const list = isLight ? CUSTOM_ACCENTS_LIGHT : CUSTOM_ACCENTS_DARK;
    return list[Math.abs(h) % list.length];
  }

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.csg-root {
  --csg-bg: var(--bg, var(--background, #090b10));
  --csg-fg: var(--fg, var(--foreground, #eef2f8));
  --csg-card: var(--surface, var(--card, #121722));
  --csg-toolbar-bg: var(--surface, var(--card, #121722));
  --csg-border: var(--border-color, var(--border, rgba(148, 163, 184, 0.2)));
  --csg-primary: var(--accent, var(--primary, #5b8cff));
  --csg-muted: var(--fg-muted, var(--muted-foreground, #8492a8));
  --csg-surface-2: rgba(148, 163, 184, 0.08);
  --csg-surface-hover: rgba(148, 163, 184, 0.16);
  --csg-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--csg-bg);
  color: var(--csg-fg);
  border: 1px solid var(--csg-border);
  border-radius: 12px;
  overflow: hidden;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-sizing: border-box;
  outline: none;
}

.csg-root[data-csg-theme="dark"] {
  --csg-bg: #090b10;
  --csg-fg: #eef2f8;
  --csg-card: #121722;
  --csg-toolbar-bg: #121722;
  --csg-border: rgba(255, 255, 255, 0.095);
  --csg-primary: #5b8cff;
  --csg-muted: #8492a8;
  --csg-surface-2: rgba(148, 163, 184, 0.08);
  --csg-surface-hover: rgba(148, 163, 184, 0.16);
  --csg-shadow: 0 10px 30px rgba(0, 0, 0, 0.34);
}

.csg-root[data-csg-theme="light"] {
  --csg-bg: #ffffff;
  --csg-fg: #0b1220;
  --csg-card: #ffffff;
  --csg-toolbar-bg: #f8fafc;
  --csg-border: rgba(15, 23, 42, 0.11);
  --csg-primary: #2563eb;
  --csg-muted: #5b6b82;
  --csg-surface-2: rgba(15, 23, 42, 0.04);
  --csg-surface-hover: rgba(15, 23, 42, 0.085);
  --csg-shadow: 0 10px 26px rgba(15, 23, 42, 0.10);
}

.csg-root *, .csg-root *::before, .csg-root *::after {
  box-sizing: border-box;
}

/* Toolbar */
.csg-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 8px 10px;
  background: var(--csg-toolbar-bg);
  border-bottom: 1px solid var(--csg-border);
  z-index: 4;
}

.csg-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.csg-scrubber-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 170px;
  min-width: 140px;
  padding: 2px 4px;
}

.csg-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--csg-border);
  background: var(--csg-surface-2);
  color: var(--csg-fg);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease, transform 80ms ease;
}

.csg-btn:hover:not(:disabled) {
  background: var(--csg-surface-hover);
  border-color: color-mix(in srgb, var(--csg-fg) 26%, transparent);
}

.csg-btn:active:not(:disabled) {
  transform: translateY(0.5px);
}

.csg-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}

.csg-btn-icon {
  width: 28px;
  padding: 0;
}

.csg-btn-primary {
  background: color-mix(in srgb, var(--csg-primary) 18%, var(--csg-card));
  border-color: color-mix(in srgb, var(--csg-primary) 48%, transparent);
  color: var(--csg-fg);
}

.csg-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--csg-primary) 28%, var(--csg-card));
}

.csg-btn.is-active {
  background: color-mix(in srgb, var(--csg-primary) 20%, var(--csg-card));
  border-color: color-mix(in srgb, var(--csg-primary) 60%, transparent);
  color: var(--csg-fg);
}

.csg-live-pill {
  padding: 0 9px;
  border-radius: 999px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.csg-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--csg-muted);
  display: inline-block;
  flex-shrink: 0;
}

.csg-live-pill.is-live .csg-live-dot {
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.24);
  animation: csg-blink 1.8s ease-in-out infinite;
}

.csg-live-pill.has-unseen {
  border-color: color-mix(in srgb, var(--csg-primary) 60%, transparent);
}

.csg-range {
  -webkit-appearance: none;
  appearance: none;
  flex: 1 1 auto;
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--csg-border);
  outline: none;
  cursor: pointer;
}

.csg-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--csg-primary);
  border: 2px solid var(--csg-card);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  cursor: pointer;
  transition: transform 100ms ease;
}

.csg-range::-webkit-slider-thumb:hover {
  transform: scale(1.15);
}

.csg-range::-moz-range-thumb {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--csg-primary);
  border: 2px solid var(--csg-card);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  cursor: pointer;
}

.csg-seq-counter {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--csg-muted);
  min-width: 56px;
  text-align: right;
  white-space: nowrap;
}

.csg-sep {
  width: 1px;
  height: 18px;
  background: var(--csg-border);
  margin: 0 2px;
  flex-shrink: 0;
}

/* Stage */
.csg-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  user-select: none;
  touch-action: none;
}

.csg-svg {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
}

.csg-svg.is-panning {
  cursor: grabbing;
}

.csg-hud-stats {
  position: absolute;
  top: 10px;
  left: 10px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--csg-card) 86%, transparent);
  backdrop-filter: blur(6px);
  border: 1px solid var(--csg-border);
  font-size: 11px;
  color: var(--csg-muted);
  pointer-events: none;
  z-index: 3;
}

.csg-hud-stats strong {
  color: var(--csg-fg);
  font-weight: 600;
}

.csg-zoom-controls {
  position: absolute;
  bottom: 10px;
  right: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--csg-card) 88%, transparent);
  backdrop-filter: blur(6px);
  border: 1px solid var(--csg-border);
  z-index: 3;
}

.csg-zoom-controls .csg-btn {
  height: 24px;
  font-size: 11px;
  padding: 0 7px;
  border-color: transparent;
  background: transparent;
}

.csg-zoom-controls .csg-btn:hover:not(:disabled) {
  background: var(--csg-surface-hover);
}

/* SVG Graph Entities */
.csg-edge-group {
  transition: opacity 150ms ease;
}

.csg-edge-group.is-dimmed {
  opacity: 0.18;
}

.csg-edge-path {
  fill: none;
  stroke-linecap: round;
  transition: stroke 160ms ease, stroke-width 160ms ease, opacity 160ms ease;
}

.csg-edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 16;
  cursor: pointer;
}

.csg-node-group {
  cursor: pointer;
  transition: opacity 160ms ease;
}

.csg-node-group.is-dimmed {
  opacity: 0.34;
}

.csg-node-group.is-dragging {
  cursor: grabbing;
}

.csg-node-pill {
  transition: stroke-width 140ms ease, filter 140ms ease;
}

.csg-node-group:hover .csg-node-pill {
  filter: drop-shadow(0 4px 12px rgba(0, 0, 0, 0.28));
}

.csg-root[data-csg-theme="light"] .csg-node-group:hover .csg-node-pill {
  filter: drop-shadow(0 4px 10px rgba(15, 23, 42, 0.14));
}

.csg-status-pulse {
  transform-box: fill-box;
  transform-origin: center;
  animation: csg-pulse-ring 1.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.csg-broadcast-wave {
  transform-box: fill-box;
  transform-origin: center;
  pointer-events: none;
}

/* Tooltip */
.csg-tooltip {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 10;
  max-width: 260px;
  padding: 9px 11px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--csg-card) 96%, transparent);
  backdrop-filter: blur(8px);
  border: 1px solid var(--csg-border);
  box-shadow: var(--csg-shadow);
  color: var(--csg-fg);
  font-size: 11.5px;
  line-height: 1.4;
  pointer-events: none;
  opacity: 0;
  transform: translate3d(-9999px, -9999px, 0);
  transition: opacity 110ms ease;
}

.csg-tooltip.is-visible {
  opacity: 1;
}

.csg-tt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.csg-tt-name {
  font-weight: 650;
  font-size: 12.5px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.csg-tt-badge {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid currentColor;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.csg-tt-model {
  color: var(--csg-muted);
  font-size: 11px;
  margin-bottom: 6px;
  word-break: break-word;
}

.csg-tt-activity {
  font-size: 11px;
  padding: 4px 7px;
  border-radius: 6px;
  background: var(--csg-surface-2);
  color: var(--csg-fg);
  margin-bottom: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.csg-tt-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--csg-border);
}

.csg-tt-metric {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.csg-tt-metric-label {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--csg-muted);
}

.csg-tt-metric-val {
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

/* Empty Overlay */
.csg-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
  color: var(--csg-muted);
  pointer-events: none;
}

.csg-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--csg-fg);
}

.csg-empty-sub {
  font-size: 12px;
  max-width: 300px;
}

/* Replay Message Preview Strip */
.csg-preview {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 7px 11px;
  background: var(--csg-toolbar-bg);
  border-top: 1px solid var(--csg-border);
  font-size: 12px;
  line-height: 1.35;
  z-index: 4;
}

.csg-preview.is-clickable {
  cursor: pointer;
  transition: background 120ms ease;
}

.csg-preview.is-clickable:hover {
  background: color-mix(in srgb, var(--csg-primary) 9%, var(--csg-card));
}

.csg-preview-seq {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--csg-primary) 16%, transparent);
  color: var(--csg-primary);
  font-weight: 700;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.csg-preview-route {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}

.csg-preview-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
}

.csg-preview-arrow {
  color: var(--csg-muted);
  font-weight: 400;
}

.csg-preview-recip {
  color: var(--csg-muted);
  font-weight: 500;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.csg-preview-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
  flex-shrink: 0;
}

.csg-root[data-csg-theme="light"] .csg-preview-tag {
  background: rgba(22, 163, 74, 0.12);
  color: #15803d;
}

.csg-preview-snippet {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--csg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.csg-preview-jump {
  font-size: 11px;
  font-weight: 600;
  color: var(--csg-primary);
  flex-shrink: 0;
  white-space: nowrap;
}

.csg-preview-empty {
  color: var(--csg-muted);
  font-size: 11.5px;
}

@media (max-width: 520px) {
  .csg-toolbar {
    padding: 6px 8px;
    gap: 5px;
  }
  .csg-btn {
    height: 26px;
    padding: 0 7px;
    font-size: 11px;
  }
  .csg-btn-icon {
    width: 26px;
  }
  .csg-sep {
    display: none;
  }
  .csg-preview-jump {
    display: none;
  }
  .csg-hud-stats {
    top: 7px;
    left: 7px;
    font-size: 10.5px;
  }
}


.csg-root[data-live="true"] .csg-replay-controls,
.csg-root[data-live="true"] :is(.csg-range, .csg-seq-counter),
.csg-root[data-live="false"] [data-act="replay"] { display: none; }
.csg-scrubber-wrap { min-width: 0; flex-basis: 0; justify-content: flex-end; }
.csg-view-menu { position: relative; }
.csg-view-menu summary { list-style: none; }
.csg-view-menu summary::-webkit-details-marker { display: none; }
.csg-view-actions {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  min-width: 132px;
  display: grid;
  gap: 3px;
  padding: 5px;
  border: 1px solid var(--csg-border);
  border-radius: 9px;
  background: var(--csg-card);
  box-shadow: var(--csg-shadow);
}
.csg-view-actions button { justify-content: flex-start; }
.csg-live-pill.is-live { color: var(--csg-fg); border-color: var(--csg-border); background: transparent; }
.csg-mobile-view, .csg-handoffs { display: none; }
.csg-toolbar { flex: 0 0 auto; }
.csg-preview { flex-shrink: 0; border: 0; border-top: 1px solid var(--csg-border); text-align: start; }
.csg-preview:disabled { cursor: default; }
.csg-handoff-list { list-style: none; margin: 0; padding: 0 10px; }
.csg-handoff-list li { border-bottom: 1px solid var(--csg-border); }
.csg-handoff-list button {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-height: 54px;
  width: 100%;
  padding: 7px 2px;
  border: 0;
  color: var(--csg-fg);
  background: transparent;
  text-align: start;
  gap: 2px 8px;
  cursor: pointer;
}
.csg-handoff-route, .csg-handoff-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.csg-handoff-text, .csg-handoff-seq, .csg-handoff-empty { color: var(--csg-muted); }
.csg-handoff-text { grid-column: 1 / -1; font-size: 12px; }
.csg-handoff-empty { padding: 12px 0; }
@media (max-width: 520px) {
  .csg-mobile-view { display: inline-flex; }
  .csg-root:not([data-mobile-graph="true"]) :is(.csg-stage, .csg-preview, .csg-view-menu, .csg-replay-controls, .csg-scrubber-wrap, [data-act="replay"]) { display: none; }
  .csg-root:not([data-mobile-graph="true"]) .csg-handoffs { display: block; flex: 1 1 auto; overflow-y: auto; min-height: 0; }
}
@media (pointer: coarse) {
  .csg-btn { min-height: 44px; }
  .csg-btn-icon, .csg-zoom-controls .csg-btn { min-width: 44px; }
}
@keyframes csg-pulse-ring {
  0% { transform: scale(1); opacity: 0.72; }
  75% { transform: scale(2.35); opacity: 0; }
  100% { transform: scale(2.35); opacity: 0; }
}

@keyframes csg-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.48; }
}
`;
    document.head.appendChild(style);
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function truncate(str, maxLen) {
    if (!str) return '';
    const clean = String(str).replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, Math.max(1, maxLen - 1)) + '…';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeXml(str) {
    // Strip XML 1.0 invalid C0 control characters (e.g. ANSI ESC) so exported SVGs always parse cleanly.
    const clean = String(str ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    return escapeHtml(clean);
  }

  function formatCompact(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (num >= 1_000) return (num / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(num));
  }

  function nonCachedTokens(member) {
    const t = member && member.tokens ? member.tokens : {};
    return Math.max(0, (Number(t.input) || 0) - (Number(t.cache_read) || 0));
  }

  function shortModelLabel(member) {
    if (!member) return '';
    if (member.provider === 'human' || member.role === 'coordinator') {
      return member.role === 'coordinator' && member.provider === 'human' ? 'coordinator' : (member.model || 'human');
    }
    const raw = String(member.model || member.provider || '').trim();
    if (!raw) return member.provider || 'agent';
    const compact = raw
      .replace(/^claude-/, '')
      .replace(/^gemini-/, 'g')
      .replace(/^gpt-/, 'gpt')
      .replace(/-medium$/, '')
      .replace(/-high$/, '')
      .replace(/-xhigh$/, '');
    const suffix = member.effort ? ` · ${member.effort}` : '';
    return truncate(compact + suffix, 19);
  }

  function parseCssColorToRgb(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim();
    const rgbMatch = s.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i);
    if (rgbMatch) {
      return { r: Number(rgbMatch[1]), g: Number(rgbMatch[2]), b: Number(rgbMatch[3]) };
    }
    const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hexMatch) {
      let h = hexMatch[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
      };
    }
    return null;
  }

  function isLightRgb(rgb) {
    if (!rgb) return false;
    const lum = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
    return lum > 145;
  }

  function createSvgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) el.setAttribute(k, String(v));
      }
    }
    return el;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 400);
  }

  function safeFilename(base) {
    return String(base || 'swarm').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'swarm';
  }

  /* ------------------------------------------------------------------------
   * Graph Frame Computation
   * ------------------------------------------------------------------------ */

  function resolveMessageRecipients(msg, nodeList, nodeNamesSet) {
    const direct = new Set();
    if (Array.isArray(msg.mentions)) {
      for (const m of msg.mentions) {
        if (m !== msg.agent && nodeNamesSet.has(m)) direct.add(m);
      }
    }
    if (Array.isArray(msg.channel_mentions) && msg.channel_mentions.length > 0) {
      const chSet = new Set(msg.channel_mentions);
      for (const node of nodeList) {
        if (node.id === msg.agent) continue;
        if (Array.isArray(node.channels) && node.channels.some((c) => chSet.has(c))) {
          direct.add(node.id);
        }
      }
    }
    const viaAll = new Set();
    if (msg.all) {
      for (const name of nodeNamesSet) {
        if (name !== msg.agent) viaAll.add(name);
      }
    }
    return { direct, viaAll };
  }

  function buildFrameData(snapshot, cursor, options) {
    const state = snapshot && snapshot.state ? snapshot.state : null;
    const allMessages = Array.isArray(snapshot && snapshot.messages) ? snapshot.messages : [];
    const fallbackGraph = snapshot && snapshot.graph ? snapshot.graph : null;

    const rawMembers = [];
    if (state && state.members && typeof state.members === 'object') {
      for (const [id, m] of Object.entries(state.members)) {
        rawMembers.push({ ...m, id, name: m.name || id });
      }
    } else if (fallbackGraph && Array.isArray(fallbackGraph.nodes)) {
      for (const n of fallbackGraph.nodes) {
        const id = n.id || n.name;
        if (id) rawMembers.push({ ...n, id, name: n.name || id });
      }
    }

    const nodeNamesSet = new Set(rawMembers.map((m) => m.id));
    const clampedCursor = clamp(cursor, 0, allMessages.length);
    const slicedMessages = allMessages.slice(0, clampedCursor);
    const activeMessage = clampedCursor > 0 ? slicedMessages[clampedCursor - 1] : null;

    const broadcastCountByAgent = new Map();
    const slicePostsByAgent = new Map();
    const touchedNodes = new Set();
    const edgeMap = new Map();

    for (const msg of slicedMessages) {
      if (!nodeNamesSet.has(msg.agent)) continue;
      touchedNodes.add(msg.agent);
      slicePostsByAgent.set(msg.agent, (slicePostsByAgent.get(msg.agent) || 0) + 1);
      if (msg.all) {
        broadcastCountByAgent.set(msg.agent, (broadcastCountByAgent.get(msg.agent) || 0) + 1);
      }
      const { direct, viaAll } = resolveMessageRecipients(msg, rawMembers, nodeNamesSet);
      const targets = new Set([...direct, ...viaAll]);
      for (const to of targets) {
        touchedNodes.add(to);
        const key = `${msg.agent}\u0000${to}`;
        let e = edgeMap.get(key);
        if (!e) {
          e = { key, from: msg.agent, to, count: 0, direct: 0, viaAll: 0 };
          edgeMap.set(key, e);
        }
        e.count += 1;
        if (direct.has(to)) e.direct += 1;
        if (msg.all) e.viaAll += 1;
      }
    }

    // If no messages exist yet but snapshot.graph provided edges (e.g. summary-only payload)
    if (allMessages.length === 0 && fallbackGraph && Array.isArray(fallbackGraph.edges)) {
      for (const ge of fallbackGraph.edges) {
        if (!nodeNamesSet.has(ge.from) || !nodeNamesSet.has(ge.to)) continue;
        const key = `${ge.from}\u0000${ge.to}`;
        edgeMap.set(key, {
          key,
          from: ge.from,
          to: ge.to,
          count: Number(ge.count) || 0,
          direct: Number(ge.direct) || 0,
          viaAll: Number(ge.viaAll) || 0,
        });
        touchedNodes.add(ge.from);
        touchedNodes.add(ge.to);
      }
    }

    // Determine visible nodes when hideInactive is enabled
    let visibleNodes = rawMembers.map((m) => ({
      ...m,
      advanced: snapshot?.advanced === true,
      broadcastCount: broadcastCountByAgent.get(m.id) || 0,
      slicePosts: slicePostsByAgent.get(m.id) || 0,
    }));

    if (options.hideInactive && visibleNodes.length > 0) {
      const filtered = visibleNodes.filter((m) => {
        if (touchedNodes.has(m.id)) return true;
        if (options.isLive && m.status === 'working' && !m.killed) return true;
        return false;
      });
      if (filtered.length > 0) {
        visibleNodes = filtered;
      }
    }

    const visibleSet = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = [];
    for (const e of edgeMap.values()) {
      if (!visibleSet.has(e.from) || !visibleSet.has(e.to)) continue;
      const weight = options.expandAll ? e.count : e.direct;
      if (weight <= 0) continue;
      visibleEdges.push({
        ...e,
        weight,
        onlyViaAll: options.expandAll && e.direct === 0 && e.viaAll > 0,
      });
    }

    // Determine active edges & recipients for the current message
    const activeEdgeKeys = new Set();
    const activeNodeIds = new Set();
    let activeBroadcastPulseNode = null;
    let activeRecipientNames = [];

    if (activeMessage && visibleSet.has(activeMessage.agent)) {
      activeNodeIds.add(activeMessage.agent);
      const { direct, viaAll } = resolveMessageRecipients(activeMessage, rawMembers, nodeNamesSet);
      const directList = [...direct].filter((id) => visibleSet.has(id));
      const allList = [...viaAll].filter((id) => visibleSet.has(id));

      if (activeMessage.all && !options.expandAll) {
        activeBroadcastPulseNode = activeMessage.agent;
      }
      const edgeTargets = options.expandAll
        ? new Set([...directList, ...allList])
        : new Set(directList);

      for (const to of edgeTargets) {
        activeEdgeKeys.add(`${activeMessage.agent}\u0000${to}`);
        activeNodeIds.add(to);
      }

      if (activeMessage.all) {
        activeRecipientNames = ['@all', ...directList.map((n) => `@${n}`)];
      } else if (directList.length > 0) {
        activeRecipientNames = directList.map((n) => `@${n}`);
      } else {
        activeRecipientNames = [`#${activeMessage.channel || 'main'}`];
      }
    }

    return {
      state,
      allMessages,
      totalMessages: allMessages.length,
      cursor: clampedCursor,
      nodes: visibleNodes,
      edges: visibleEdges,
      activeMessage,
      activeEdgeKeys,
      activeNodeIds,
      activeBroadcastPulseNode,
      activeRecipientNames,
    };
  }

  /* ------------------------------------------------------------------------
   * Pill-Node Layout Engine (Radial / Top-Anchored + Collision Relaxation)
   * ------------------------------------------------------------------------ */

  function measurePill(node, showAllBadge) {
    const nameLen = String(node.name || node.id || '').length;
    const subLen = node.advanced ? shortModelLabel(node).length : 0;
    const textChars = Math.max(nameLen, Math.ceil(subLen * 0.82));
    const badgeExtra = showAllBadge && node.broadcastCount > 0 ? 12 : 0;
    const w = clamp(Math.round(58 + textChars * 7.4 + badgeExtra), 112, 196);
    const h = 46;
    return { w, h };
  }

  function computeLayout(nodes, edges, width, height, prevPositions, pinnedPositions, expandAll) {
    const positions = new Map();
    if (!nodes.length) return positions;

    const cx = width / 2;
    const cy = height / 2;
    const padX = 28;
    const padY = 26;

    // Sort deterministically: coordinator first, then alphabetical
    const ordered = [...nodes].sort((a, b) => {
      const aCoord = a.id === 'coordinator' || a.role === 'coordinator' ? 0 : 1;
      const bCoord = b.id === 'coordinator' || b.role === 'coordinator' ? 0 : 1;
      if (aCoord !== bCoord) return aCoord - bCoord;
      return a.id.localeCompare(b.id);
    });

    const hasCoordinator = ordered[0] && (ordered[0].id === 'coordinator' || ordered[0].role === 'coordinator');
    const peers = hasCoordinator ? ordered.slice(1) : ordered;
    const anchors = new Map();

    if (ordered.length === 1) {
      anchors.set(ordered[0].id, { x: cx, y: cy });
    } else if (ordered.length === 2) {
      const span = Math.min(width * 0.27, 190);
      anchors.set(ordered[0].id, { x: cx - span, y: cy });
      anchors.set(ordered[1].id, { x: cx + span, y: cy });
    } else if (ordered.length === 3 && hasCoordinator) {
      // Crisp Maker <-> Breaker triangle: coordinator top-center, two workers facing each other below
      const spreadX = clamp(width * 0.29, 115, 240);
      const topY = clamp(height * 0.24, 72, 130);
      const botY = clamp(height * 0.69, height - 150, height - 76);
      anchors.set(ordered[0].id, { x: cx, y: topY });
      anchors.set(peers[0].id, { x: cx - spreadX, y: botY });
      anchors.set(peers[1].id, { x: cx + spreadX, y: botY });
    } else if (hasCoordinator) {
      // Coordinator anchored gently above center; peers arrayed radially on a balanced ellipse
      anchors.set(ordered[0].id, { x: cx, y: height * 0.15 });
      const rx = clamp(width * 0.35, 135, width * 0.41);
      const ry = height * 0.27;
      const startAngle = Math.PI / 2;
      peers.forEach((p, idx) => {
        const angle = startAngle + (idx * Math.PI * 2) / peers.length;
        anchors.set(p.id, {
          x: cx + Math.cos(angle) * rx,
          y: height * 0.58 + Math.sin(angle) * ry,
        });
      });
    } else {
      const rx = clamp(width * 0.33, 120, width * 0.4);
      const ry = clamp(height * 0.33, 105, height * 0.38);
      ordered.forEach((p, idx) => {
        const angle = -Math.PI / 2 + (idx * Math.PI * 2) / ordered.length;
        anchors.set(p.id, {
          x: cx + Math.cos(angle) * rx,
          y: cy + Math.sin(angle) * ry,
        });
      });
    }

    const items = ordered.map((node) => {
      const dim = measurePill(node, !expandAll);
      const pinned = pinnedPositions.get(node.id);
      const anchor = anchors.get(node.id) || { x: cx, y: cy };
      const prev = prevPositions.get(node.id);
      // Use pinned position if user dragged this node; otherwise start near anchor
      const x = pinned ? pinned.x : (prev ? prev.x * 0.25 + anchor.x * 0.75 : anchor.x);
      const y = pinned ? pinned.y : (prev ? prev.y * 0.25 + anchor.y * 0.75 : anchor.y);
      return {
        id: node.id,
        x,
        y,
        ax: anchor.x,
        ay: anchor.y,
        w: dim.w,
        h: dim.h,
        pinned: Boolean(pinned),
      };
    });

    const itemById = new Map(items.map((it) => [it.id, it]));

    // Force-relaxation + strict AABB pill-collision solver
    const iterations = 56;
    for (let iter = 0; iter < iterations; iter++) {
      const cooling = 1 - iter / (iterations * 1.15);

      // 1. Mild anchor spring to preserve readable structure
      for (const it of items) {
        if (it.pinned) continue;
        it.x += (it.ax - it.x) * 0.14 * cooling;
        it.y += (it.ay - it.y) * 0.14 * cooling;
      }

      // 2. Subtle edge attraction for heavily interacting peers
      for (const e of edges) {
        const a = itemById.get(e.from);
        const b = itemById.get(e.to);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const ideal = Math.max((a.w + b.w) * 0.65, 195);
        if (dist > ideal) {
          const pull = Math.min(0.035, 0.008 * Math.log2(e.weight + 1)) * cooling;
          const fx = (dx / dist) * (dist - ideal) * pull;
          const fy = (dy / dist) * (dist - ideal) * pull;
          if (!a.pinned) { a.x += fx; a.y += fy; }
          if (!b.pinned) { b.x -= fx; b.y -= fy; }
        }
      }

      // 3. Strict pill bounding-box collision resolution (zero label overlap)
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const a = items[i];
          const b = items[j];
          const minX = (a.w + b.w) / 2 + padX;
          const minY = (a.h + b.h) / 2 + padY;
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          const overlapX = minX - Math.abs(dx);
          const overlapY = minY - Math.abs(dy);
          if (overlapX > 0 && overlapY > 0) {
            if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) {
              dx = 1;
              dy = 0.5;
            }
            if (overlapX < overlapY) {
              const push = overlapX * 0.56 * (dx >= 0 ? 1 : -1);
              if (!a.pinned && !b.pinned) {
                a.x -= push;
                b.x += push;
              } else if (!a.pinned) {
                a.x -= push * 1.8;
              } else if (!b.pinned) {
                b.x += push * 1.8;
              }
            } else {
              const push = overlapY * 0.56 * (dy >= 0 ? 1 : -1);
              if (!a.pinned && !b.pinned) {
                a.y -= push;
                b.y += push;
              } else if (!a.pinned) {
                a.y -= push * 1.8;
              } else if (!b.pinned) {
                b.y += push * 1.8;
              }
            }
          }
        }
      }

      // 4. Keep inside viewBox margins
      for (const it of items) {
        if (it.pinned) continue;
        const marginX = it.w / 2 + 28;
        const marginY = it.h / 2 + 34;
        it.x = clamp(it.x, marginX, Math.max(marginX, width - marginX));
        it.y = clamp(it.y, marginY, Math.max(marginY, height - marginY));
      }
    }

    for (const it of items) {
      positions.set(it.id, { x: it.x, y: it.y, w: it.w, h: it.h });
    }
    return positions;
  }

  /* ------------------------------------------------------------------------
   * Quadratic Bezier Edge Clipping to Rounded Pill Boundaries
   * ------------------------------------------------------------------------ */

  function intersectPillEdge(cx, cy, w, h, tx, ty, pad) {
    const dx = tx - cx;
    const dy = ty - cy;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.001) return { x: cx, y: cy };
    const ux = dx / dist;
    const uy = dy / dist;
    const rx = w / 2 + pad;
    const ry = h / 2 + pad;
    const r = Math.min(ry, h / 2 + pad);
    const straightHalf = Math.max(0, rx - r);

    // Exact ray intersection with stadium / capsule (pill)
    // Check top/bottom flat edges first, then left/right semicircles
    let bestT = Infinity;

    if (Math.abs(uy) > 1e-6) {
      const tTop = -ry / uy;
      if (tTop > 0) {
        const hitX = ux * tTop;
        if (Math.abs(hitX) <= straightHalf + 0.5) bestT = Math.min(bestT, tTop);
      }
      const tBot = ry / uy;
      if (tBot > 0) {
        const hitX = ux * tBot;
        if (Math.abs(hitX) <= straightHalf + 0.5) bestT = Math.min(bestT, tBot);
      }
    }

    // Semicircles centered at (-straightHalf, 0) and (+straightHalf, 0)
    for (const scx of [-straightHalf, straightHalf]) {
      // Solve |(t*ux - scx, t*uy)|^2 = r^2
      const b = -2 * scx * ux;
      const c = scx * scx - r * r;
      const disc = b * b - 4 * c;
      if (disc >= 0) {
        const sqrtD = Math.sqrt(disc);
        const t1 = (-b - sqrtD) / 2;
        const t2 = (-b + sqrtD) / 2;
        for (const t of [t1, t2]) {
          if (t > 0) {
            const hx = ux * t;
            if ((scx >= 0 && hx >= straightHalf - 0.5) || (scx <= 0 && hx <= -straightHalf + 0.5)) {
              bestT = Math.min(bestT, t);
            }
          }
        }
      }
    }

    if (!Number.isFinite(bestT)) {
      // Fallback to box intersection
      const txBox = Math.abs(ux) > 1e-6 ? rx / Math.abs(ux) : Infinity;
      const tyBox = Math.abs(uy) > 1e-6 ? ry / Math.abs(uy) : Infinity;
      bestT = Math.min(txBox, tyBox);
    }

    return { x: cx + ux * bestT, y: cy + uy * bestT };
  }

  function evalQuadBezier(p0, pc, p1, t) {
    const mt = 1 - t;
    return {
      x: mt * mt * p0.x + 2 * mt * t * pc.x + t * t * p1.x,
      y: mt * mt * p0.y + 2 * mt * t * pc.y + t * t * p1.y,
    };
  }

  function computeEdgeGeometry(fromPos, toPos, hasReverse, center) {
    const dx = toPos.x - fromPos.x;
    const dy = toPos.y - fromPos.y;
    const dist = Math.hypot(dx, dy) || 1;
    // Left-hand normal of (from -> to); naturally flips sign for (to -> from)
    const nx = -dy / dist;
    const ny = dx / dist;

    let curveOffset;
    if (hasReverse) {
      curveOffset = clamp(dist * 0.16, 26, 56);
    } else {
      // Gently bow outward from viewport center so edges stay clear of central coordinator
      const midX = (fromPos.x + toPos.x) / 2;
      const midY = (fromPos.y + toPos.y) / 2;
      const outX = midX - center.x;
      const outY = midY - center.y;
      const side = (nx * outX + ny * outY) >= 0 ? 1 : -1;
      curveOffset = side * clamp(dist * 0.085, 14, 30);
    }

    const ctrl = {
      x: (fromPos.x + toPos.x) / 2 + nx * curveOffset,
      y: (fromPos.y + toPos.y) / 2 + ny * curveOffset,
    };

    const start = intersectPillEdge(fromPos.x, fromPos.y, fromPos.w, fromPos.h, ctrl.x, ctrl.y, 4);
    const end = intersectPillEdge(toPos.x, toPos.y, toPos.w, toPos.h, ctrl.x, ctrl.y, 9);
    const endAngle = Math.atan2(end.y - ctrl.y, end.x - ctrl.x);

    return {
      start,
      ctrl,
      end,
      endAngle,
      d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    };
  }

  /* ------------------------------------------------------------------------
   * Main Interactive Graph Instance
   * ------------------------------------------------------------------------ */

  function placeEdgeCountLabels(edges, geometries, positions, width, height) {
    const labels = new Map();
    const nodes = [...positions.values()];
    const overlaps = (a, b, gap) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + gap &&
      Math.abs(a.y - b.y) < (a.h + b.h) / 2 + gap;
    for (const edge of edges) {
      const geometry = geometries.get(edge.key);
      if (!geometry) continue;
      const text = String(edge.weight);
      const w = Math.max(20, 11 + text.length * 6.5);
      const h = 17;
      for (const t of [0.5, 0.38, 0.62, 0.26, 0.74]) {
        const { x, y } = evalQuadBezier(geometry.start, geometry.ctrl, geometry.end, t);
        const label = { x, y, w, h, text };
        if (x < w / 2 + 4 || x > width - w / 2 - 4 || y < h / 2 + 4 || y > height - h / 2 - 4) continue;
        if (nodes.some((node) => overlaps(label, node, 9))) continue;
        if ([...labels.values()].some((other) => overlaps(label, other, 5))) continue;
        labels.set(edge.key, label);
        break;
      }
    }
    return labels;
  }

  function plainCaption(text) {
    return String(text || '')
      .replace(/^\s*(?:[`~]{3,}[^\n]*|#{1,6}(?=\s)|>|[-+*](?=\s)|\d+[.)](?=\s))/gm, '')
      .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ').trim();
  }

  function createGraphInstance() {
    let container = null;
    let opts = {};
    let rootEl = null;
    let refs = null;
    let resizeObserver = null;
    let themeObserver = null;

    let pendingSnapshot = null;
    let currentSnapshot = null;
    let currentSwarmId = null;
    let hasInitializedSwarm = false;
    let explicitTheme = null;
    const messageCaption = (message) => currentSnapshot?.blind ? message.text : plainCaption(message.text);

    // Interactive state
    let isLive = true;
    let cursor = 0;
    let unseenCount = 0;
    let isPlaying = false;
    let speedIdx = 0; // 1x, 2x, 4x
    let hideInactive = false;
    let expandAll = false;
    let selectedMember = null;
    let hoveredMember = null;
    let hoveredEdgeKey = null;

    // Geometry & viewport state
    let viewW = 860;
    let viewH = 490;
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let lastPositions = new Map();
    let pinnedPositions = new Map();
    const lastEdgeGeoms = new Map();
    let countLabels = new Map();
    let handoffSignature = "";
    let lastFrameData = null;

    // Animation state
    let playTimer = null;
    let animRaf = null;
    let activePackets = [];
    let activePulses = [];
    let lastAnimatedSeq = 0;

    // Pointer drag / pan state
    let dragState = null;

    function resolvePalette() {
      const fallbackDark = {
        isLight: false,
        bg: '#090b10',
        fg: '#eef2f8',
        card: '#121722',
        toolbarBg: '#121722',
        border: 'rgba(148, 163, 184, 0.22)',
        borderHex: '#283244',
        primary: '#5b8cff',
        muted: '#8492a8',
        edgeBase: 'rgba(148, 163, 184, 0.44)',
        edgeViaAll: 'rgba(148, 163, 184, 0.30)',
        pillShadow: 'rgba(0, 0, 0, 0.36)',
        countBg: '#101521',
        statusOk: '#22c55e',
        statusErr: '#ef4444',
        packetCore: '#ffffff',
        nodeSheenOpacity: '0.24',
      };
      const fallbackLight = {
        isLight: true,
        bg: '#ffffff',
        fg: '#0b1220',
        card: '#ffffff',
        toolbarBg: '#f8fafc',
        border: 'rgba(15, 23, 42, 0.13)',
        borderHex: '#cbd5e1',
        primary: '#2563eb',
        muted: '#5b6b82',
        edgeBase: 'rgba(51, 65, 85, 0.42)',
        edgeViaAll: 'rgba(100, 116, 139, 0.28)',
        pillShadow: 'rgba(15, 23, 42, 0.09)',
        countBg: '#f8fafc',
        statusOk: '#16a34a',
        statusErr: '#dc2626',
        packetCore: '#ffffff',
        nodeSheenOpacity: '0.16',
      };

      if (!rootEl || typeof window === 'undefined') {
        return explicitTheme === 'light' ? fallbackLight : fallbackDark;
      }

      if (explicitTheme === 'light') return fallbackLight;
      if (explicitTheme === 'dark') return fallbackDark;

      const cs = window.getComputedStyle(rootEl);
      const bg = cs.backgroundColor || '';
      const fg = cs.color || '';
      const toolbarBg = refs && refs.toolbar ? window.getComputedStyle(refs.toolbar).backgroundColor : '';
      const border = cs.borderTopColor || '';
      const mutedComputed = refs && refs.seqCounter ? window.getComputedStyle(refs.seqCounter).color : '';
      const primaryComputed = refs && refs.previewProbe ? window.getComputedStyle(refs.previewProbe).color : '';
      const primaryRaw = primaryComputed || cs.getPropertyValue('--primary').trim() || cs.getPropertyValue('--csg-primary').trim();
      const mutedRaw = mutedComputed || cs.getPropertyValue('--muted-foreground').trim() || cs.getPropertyValue('--csg-muted').trim();

      let isLight = false;
      const docTheme = document.documentElement.getAttribute('data-theme')
        || document.body.getAttribute('data-theme')
        || '';
      if (docTheme === 'light' || document.documentElement.classList.contains('light')) {
        isLight = true;
      } else if (docTheme === 'dark' || document.documentElement.classList.contains('dark')) {
        isLight = false;
      } else {
        const rgb = parseCssColorToRgb(bg);
        isLight = rgb ? isLightRgb(rgb) : false;
      }

      const base = isLight ? fallbackLight : fallbackDark;
      return {
        ...base,
        isLight,
        bg: bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : base.bg,
        fg: fg || base.fg,
        card: base.card,
        toolbarBg: toolbarBg && toolbarBg !== 'rgba(0, 0, 0, 0)' ? toolbarBg : base.toolbarBg,
        border: border || base.border,
        primary: primaryRaw && !primaryRaw.startsWith('var(') ? primaryRaw : base.primary,
        muted: mutedRaw && !mutedRaw.startsWith('var(') ? mutedRaw : base.muted,
      };
    }

    function providerColor(provider, palette) {
      const key = String(provider || '').toLowerCase();
      const isLight = Boolean(palette && palette.isLight);
      if (key === 'neutral') return palette.muted;
      const entry = PROVIDER_THEMES[key];
      if (entry) {
        const val = isLight ? entry.light : entry.dark;
        return val || (palette ? palette.primary : (isLight ? '#2563eb' : '#5b8cff'));
      }
      if (key) return hashProviderAccent(key, isLight);
      return isLight ? PROVIDER_THEMES.default.light : PROVIDER_THEMES.default.dark;
    }

    function providerLabel(provider) {
      const key = String(provider || '').toLowerCase();
      if (PROVIDER_THEMES[key]) return PROVIDER_THEMES[key].label;
      return provider ? String(provider) : 'Agent';
    }

    function syncThemeAttr() {
      if (!rootEl) return;
      if (explicitTheme === 'light' || explicitTheme === 'dark') {
        rootEl.setAttribute('data-csg-theme', explicitTheme);
      } else {
        const docTheme = document.documentElement.getAttribute('data-theme')
          || (document.documentElement.classList.contains('light') ? 'light' : '')
          || (document.documentElement.classList.contains('dark') ? 'dark' : '');
        if (docTheme === 'light' || docTheme === 'dark') {
          rootEl.setAttribute('data-csg-theme', docTheme);
        } else {
          rootEl.removeAttribute('data-csg-theme');
        }
      }
    }

    /* ----------------------------------------------------------------------
     * DOM Construction
     * ---------------------------------------------------------------------- */

    function buildShell() {
      const root = document.createElement('div');
      root.className = 'csg-root';
      root.tabIndex = 0;

      root.innerHTML = `
        <div class="csg-toolbar" role="toolbar" aria-label="Graph replay and view controls">
          <button type="button" class="csg-btn csg-mobile-view" data-act="toggle-view">View graph</button>
          <button type="button" class="csg-btn" data-act="replay">Replay</button>
          <div class="csg-group csg-replay-controls">
            <button type="button" class="csg-btn csg-btn-icon" data-act="step-back" title="Step back (Left arrow)" aria-label="Step back">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M3 3h2v10H3V3zm3.5 5L13 3v10L6.5 8z"/></svg>
            </button>
            <button type="button" class="csg-btn csg-btn-icon csg-btn-primary" data-act="play-toggle" title="Play / Pause replay (Space)" aria-label="Play or pause">
              <svg class="csg-ico-play" width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 3l9 5-9 5V3z"/></svg>
              <svg class="csg-ico-pause" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" style="display:none"><path d="M4 3h3v10H4V3zm5 0h3v10H9V3z"/></svg>
            </button>
            <button type="button" class="csg-btn csg-btn-icon" data-act="step-fwd" title="Step forward (Right arrow)" aria-label="Step forward">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M11 3h2v10h-2V3zM3 3l6.5 5L3 13V3z"/></svg>
            </button>
            <button type="button" class="csg-btn" data-act="speed" title="Cycle replay speed">1x</button>
          </div>

          <div class="csg-scrubber-wrap">
            <input type="range" name="graph-timeline" class="csg-range" min="0" max="0" value="0" aria-label="Timeline replay scrubber" />
            <span class="csg-seq-counter">#0 / #0</span>
            <button type="button" class="csg-btn csg-live-pill is-live" data-act="live" title="Snap to live latest messages">
              <span class="csg-live-label">Live</span>
            </button>
          </div>

          <details class="csg-view-menu">
            <summary class="csg-btn">View <span aria-hidden="true">⋯</span></summary>
            <div class="csg-view-actions">
              <button type="button" class="csg-btn" data-act="zoom-fit">Fit</button>
              <button type="button" class="csg-btn" data-act="hide-inactive" aria-pressed="false">Hide inactive</button>
              <button type="button" class="csg-btn" data-act="expand-all" aria-pressed="false">Expand @all</button>
            <button type="button" class="csg-btn" data-act="export-svg" title="Export standalone themed SVG" aria-label="Export SVG">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v8m0 0l-3-3m3 3l3-3M2.5 12.5h11"/></svg>
              Export SVG
            </button>
            <button type="button" class="csg-btn" data-act="export-png" title="Export Replay PNG (2x Canvas)" aria-label="Export Replay PNG">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.8"/><circle cx="5.7" cy="6.6" r="1"/><path d="M14 10.5l-3.2-3.2-4.6 4.7"/></svg>
              Export PNG
            </button>
              <span class="csg-primary-probe" style="display:none;color:var(--csg-primary)"></span>
            </div>
          </details>
        </div>
        <section class="csg-handoffs" aria-label="Handoffs"><ol class="csg-handoff-list"></ol></section>

        <div class="csg-stage">
          <svg class="csg-svg" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Cross-Swarm communication graph">
            <defs>
              <filter class="csg-glow-filter" x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="3.2" result="blur"></feGaussianBlur>
                <feMerge>
                  <feMergeNode in="blur"></feMergeNode>
                  <feMergeNode in="SourceGraphic"></feMergeNode>
                </feMerge>
              </filter>
            </defs>
            <g class="csg-viewport">
              <g class="csg-layer-edges"></g>
              <g class="csg-layer-active-edges"></g>
              <g class="csg-layer-packets"></g>
              <g class="csg-layer-nodes"></g>
            </g>
          </svg>

          <div class="csg-zoom-controls">
            <button type="button" class="csg-btn" data-act="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
            <button type="button" class="csg-btn" data-act="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
          </div>

          <div class="csg-tooltip" role="tooltip"></div>
          <div class="csg-empty" style="display:none">
            <div class="csg-empty-title">No swarm graph yet</div>
            <div class="csg-empty-sub">Launch a swarm or run the live demo to visualize cross-model handoffs and replay message flow.</div>
          </div>
        </div>

        <button type="button" class="csg-preview" aria-label="Open selected handoff in Board"></button>
      `;

      // Unique IDs per mount so multiple instances or SVGs never clash
      const uid = 'csg-' + Math.random().toString(36).slice(2, 8);
      const glowFilter = root.querySelector('.csg-glow-filter');
      glowFilter.id = `${uid}-glow`;

      refs = {
        uid,
        toolbar: root.querySelector('.csg-toolbar'),
        stage: root.querySelector('.csg-stage'),
        svg: root.querySelector('.csg-svg'),
        handoffs: root.querySelector('.csg-handoff-list'),
        btnReplay: root.querySelector('[data-act="replay"]'),
        btnMobileView: root.querySelector('[data-act="toggle-view"]'),
        viewport: root.querySelector('.csg-viewport'),
        layerEdges: root.querySelector('.csg-layer-edges'),
        layerActiveEdges: root.querySelector('.csg-layer-active-edges'),
        layerPackets: root.querySelector('.csg-layer-packets'),
        layerNodes: root.querySelector('.csg-layer-nodes'),
        tooltip: root.querySelector('.csg-tooltip'),
        empty: root.querySelector('.csg-empty'),
        preview: root.querySelector('.csg-preview'),
        range: root.querySelector('.csg-range'),
        seqCounter: root.querySelector('.csg-seq-counter'),
        btnBack: root.querySelector('[data-act="step-back"]'),
        btnPlay: root.querySelector('[data-act="play-toggle"]'),
        icoPlay: root.querySelector('.csg-ico-play'),
        icoPause: root.querySelector('.csg-ico-pause'),
        btnFwd: root.querySelector('[data-act="step-fwd"]'),
        btnSpeed: root.querySelector('[data-act="speed"]'),
        btnLive: root.querySelector('[data-act="live"]'),
        liveLabel: root.querySelector('.csg-live-label'),
        btnHideInactive: root.querySelector('[data-act="hide-inactive"]'),
        btnExpandAll: root.querySelector('[data-act="expand-all"]'),
        btnExportSvg: root.querySelector('[data-act="export-svg"]'),
        btnExportPng: root.querySelector('[data-act="export-png"]'),
        previewProbe: root.querySelector('.csg-primary-probe'),
        btnZoomIn: root.querySelector('[data-act="zoom-in"]'),
        btnZoomOut: root.querySelector('[data-act="zoom-out"]'),
        btnZoomFit: root.querySelector('[data-act="zoom-fit"]'),
      };

      return root;
    }

    /* ----------------------------------------------------------------------
     * Replay Transport & Controls
     * ---------------------------------------------------------------------- */

    function currentStepDelayMs() {
      const spd = SPEEDS[speedIdx] || 1;
      return Math.round(1150 / spd);
    }

    function stopPlayback() {
      isPlaying = false;
      if (playTimer) {
        clearTimeout(playTimer);
        playTimer = null;
      }
      updateToolbarState();
    }

    function scheduleNextReplayStep() {
      if (!isPlaying) return;
      if (playTimer) clearTimeout(playTimer);
      playTimer = setTimeout(() => {
        if (!isPlaying) return;
        const total = currentSnapshot && Array.isArray(currentSnapshot.messages) ? currentSnapshot.messages.length : 0;
        if (cursor < total) {
          cursor += 1;
          if (cursor >= total) {
            isLive = true;
            unseenCount = 0;
            renderFrame({ animatePacket: true });
            stopPlayback();
            return;
          }
          renderFrame({ animatePacket: true });
          scheduleNextReplayStep();
        } else {
          isLive = true;
          unseenCount = 0;
          stopPlayback();
        }
      }, currentStepDelayMs());
    }

    function togglePlay() {
      const total = currentSnapshot && Array.isArray(currentSnapshot.messages) ? currentSnapshot.messages.length : 0;
      if (total === 0) return;
      if (isPlaying) {
        stopPlayback();
        return;
      }
      isPlaying = true;
      isLive = false;
      if (cursor >= total) {
        cursor = 1;
      } else {
        cursor = Math.min(total, cursor + 1);
      }
      renderFrame({ animatePacket: true });
      if (cursor >= total) {
        isLive = true;
        unseenCount = 0;
        stopPlayback();
      } else {
        scheduleNextReplayStep();
      }
    }

    function stepBy(delta) {
      const total = currentSnapshot && Array.isArray(currentSnapshot.messages) ? currentSnapshot.messages.length : 0;
      if (total === 0) return;
      stopPlayback();
      const next = clamp(cursor + delta, 0, total);
      if (next === cursor) return;
      cursor = next;
      isLive = cursor >= total;
      if (isLive) unseenCount = 0;
      renderFrame({ animatePacket: delta > 0 && cursor > 0 });
    }

    function snapToLive() {
      const total = currentSnapshot && Array.isArray(currentSnapshot.messages) ? currentSnapshot.messages.length : 0;
      stopPlayback();
      isLive = true;
      unseenCount = 0;
      const changed = cursor !== total;
      cursor = total;
      renderFrame({ animatePacket: changed && total > 0 });
    }

    function updateToolbarState() {
      if (!refs) return;
      const total = lastFrameData ? lastFrameData.totalMessages : 0;
      const shownCursor = clamp(cursor, 0, total);
      rootEl.dataset.live = String(isLive);
      refs.btnReplay.disabled = total === 0;

      refs.range.max = String(total);
      refs.range.value = String(shownCursor);
      refs.range.disabled = total === 0;

      const activeSeq = lastFrameData && lastFrameData.activeMessage ? lastFrameData.activeMessage.seq : shownCursor;
      const maxSeq = lastFrameData && total > 0 ? lastFrameData.allMessages[total - 1].seq : 0;
      refs.seqCounter.textContent = total > 0 ? `#${activeSeq} / #${maxSeq}` : '#0 / #0';

      refs.btnBack.disabled = shownCursor <= 0;
      refs.btnFwd.disabled = shownCursor >= total;
      refs.btnPlay.disabled = total === 0;
      refs.icoPlay.style.display = isPlaying ? 'none' : '';
      refs.icoPause.style.display = isPlaying ? '' : 'none';
      refs.btnPlay.classList.toggle('is-active', isPlaying);

      refs.btnSpeed.textContent = `${SPEEDS[speedIdx]}x`;

      refs.btnLive.classList.toggle('is-live', isLive);
      refs.btnLive.classList.toggle('has-unseen', !isLive && unseenCount > 0);
      refs.liveLabel.textContent = !isLive && unseenCount > 0 ? `Live (+${unseenCount})` : 'Live';

      refs.btnHideInactive.classList.toggle('is-active', hideInactive);
      refs.btnHideInactive.setAttribute('aria-pressed', String(hideInactive));

      refs.btnExpandAll.classList.toggle('is-active', expandAll);
      refs.btnExpandAll.setAttribute('aria-pressed', String(expandAll));

      const hasNodes = Boolean(lastFrameData && lastFrameData.nodes.length > 0);
      refs.btnExportSvg.disabled = !hasNodes;
      refs.btnExportPng.disabled = !hasNodes;
    }

    /* ----------------------------------------------------------------------
     * Viewport Transform & Screen Coordinate Mapping
     * ---------------------------------------------------------------------- */

    function applyViewportTransform() {
      if (!refs) return;
      refs.viewport.setAttribute('transform', `translate(${panX.toFixed(1)} ${panY.toFixed(1)}) scale(${zoom.toFixed(3)})`);
    }

    function clientToGraphCoords(clientX, clientY) {
      const rect = refs.svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0 };
      // Account for preserveAspectRatio="xMidYMid meet"
      const scale = Math.min(rect.width / viewW, rect.height / viewH);
      const renderedW = viewW * scale;
      const renderedH = viewH * scale;
      const offsetX = (rect.width - renderedW) / 2;
      const offsetY = (rect.height - renderedH) / 2;
      const svgX = (clientX - rect.left - offsetX) / scale;
      const svgY = (clientY - rect.top - offsetY) / scale;
      return {
        x: (svgX - panX) / zoom,
        y: (svgY - panY) / zoom,
      };
    }

    function zoomAroundCenter(factor) {
      const nextZoom = clamp(zoom * factor, 0.45, 2.6);
      const cx = viewW / 2;
      const cy = viewH / 2;
      panX = cx - ((cx - panX) * nextZoom) / zoom;
      panY = cy - ((cy - panY) * nextZoom) / zoom;
      zoom = nextZoom;
      applyViewportTransform();
    }

    function resetView() {
      zoom = 1;
      panX = 0;
      panY = 0;
      pinnedPositions.clear();
      renderFrame({ animatePacket: false });
    }

    /* ----------------------------------------------------------------------
     * Packet & Broadcast Pulse Animations
     * ---------------------------------------------------------------------- */

    function triggerPacketAnimation(frame, palette) {
      if (!frame || !frame.activeMessage) return;
      const now = performance.now();
      const duration = Math.min(680, Math.max(240, currentStepDelayMs() * 0.72));
      const senderNode = frame.nodes.find((n) => n.id === frame.activeMessage.agent);
      const color = providerColor(senderNode && senderNode.provider, palette);

      for (const edgeKey of frame.activeEdgeKeys) {
        const geom = lastEdgeGeoms.get(edgeKey);
        if (!geom) continue;
        activePackets.push({
          edgeKey,
          geom,
          toId: edgeKey.split('\u0000')[1],
          color,
          startTime: now,
          duration,
        });
      }

      if (frame.activeBroadcastPulseNode) {
        const pos = lastPositions.get(frame.activeBroadcastPulseNode);
        if (pos) {
          activePulses.push({
            x: pos.x,
            y: pos.y,
            w: pos.w,
            h: pos.h,
            color,
            startTime: now,
            duration: duration * 1.15,
          });
        }
      }

      if ((activePackets.length > 0 || activePulses.length > 0) && !animRaf) {
        animRaf = requestAnimationFrame(tickAnimations);
      }
    }

    function tickAnimations(now) {
      animRaf = null;
      if (!refs) return;

      const layer = refs.layerPackets;
      while (layer.firstChild) layer.removeChild(layer.firstChild);

      const remainingPackets = [];
      for (const pkt of activePackets) {
        const rawT = (now - pkt.startTime) / pkt.duration;
        if (rawT >= 1) {
          // Spawn subtle landing ripple on recipient pill
          const targetPos = lastPositions.get(pkt.toId);
          if (targetPos) {
            activePulses.push({
              x: targetPos.x,
              y: targetPos.y,
              w: targetPos.w,
              h: targetPos.h,
              color: pkt.color,
              startTime: now,
              duration: 380,
              compact: true,
            });
          }
          continue;
        }
        remainingPackets.push(pkt);
        // Smooth ease-in-out cubic
        const t = rawT < 0.5
          ? 4 * rawT * rawT * rawT
          : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

        // Re-fetch live geometry in case user dragged a node mid-flight
        const geom = lastEdgeGeoms.get(pkt.edgeKey) || pkt.geom;
        const pos = evalQuadBezier(geom.start, geom.ctrl, geom.end, t);
        const trailPos = evalQuadBezier(geom.start, geom.ctrl, geom.end, Math.max(0, t - 0.08));

        layer.appendChild(createSvgEl('line', {
          x1: trailPos.x.toFixed(1),
          y1: trailPos.y.toFixed(1),
          x2: pos.x.toFixed(1),
          y2: pos.y.toFixed(1),
          stroke: pkt.color,
          'stroke-width': 3.5,
          'stroke-linecap': 'round',
          opacity: (0.48 * (1 - rawT * 0.25)).toFixed(2),
        }));

        layer.appendChild(createSvgEl('circle', {
          cx: pos.x.toFixed(1),
          cy: pos.y.toFixed(1),
          r: 8.5,
          fill: pkt.color,
          opacity: (0.28 * (1 - rawT * 0.3)).toFixed(2),
        }));

        layer.appendChild(createSvgEl('circle', {
          cx: pos.x.toFixed(1),
          cy: pos.y.toFixed(1),
          r: 4.4,
          fill: '#ffffff',
          stroke: pkt.color,
          'stroke-width': 2.2,
        }));
      }
      activePackets = remainingPackets;

      const remainingPulses = [];
      for (const pulse of activePulses) {
        const rawT = (now - pulse.startTime) / pulse.duration;
        if (rawT >= 1) continue;
        remainingPulses.push(pulse);
        const ease = 1 - Math.pow(1 - rawT, 3);
        const grow = pulse.compact ? 18 : 42;
        const rw = pulse.w + grow * ease;
        const rh = pulse.h + grow * ease;
        layer.appendChild(createSvgEl('rect', {
          x: (pulse.x - rw / 2).toFixed(1),
          y: (pulse.y - rh / 2).toFixed(1),
          width: rw.toFixed(1),
          height: rh.toFixed(1),
          rx: (rh / 2).toFixed(1),
          fill: 'none',
          stroke: pulse.color,
          'stroke-width': (2.2 * (1 - rawT * 0.6)).toFixed(2),
          opacity: (0.72 * (1 - rawT)).toFixed(2),
        }));
      }
      activePulses = remainingPulses;

      if (activePackets.length > 0 || activePulses.length > 0) {
        animRaf = requestAnimationFrame(tickAnimations);
      }
    }

    /* ----------------------------------------------------------------------
     * Hover Tooltips & Focus Highlighting
     * ---------------------------------------------------------------------- */

    function positionTooltip(clientX, clientY) {
      if (!refs) return;
      const stageRect = refs.stage.getBoundingClientRect();
      const tt = refs.tooltip;
      const ttW = tt.offsetWidth || 220;
      const ttH = tt.offsetHeight || 110;
      let left = clientX - stageRect.left + 14;
      let top = clientY - stageRect.top - ttH - 10;
      if (left + ttW > stageRect.width - 8) {
        left = clientX - stageRect.left - ttW - 14;
      }
      if (left < 8) left = 8;
      if (top < 8) {
        top = clientY - stageRect.top + 16;
      }
      if (top + ttH > stageRect.height - 8) {
        top = Math.max(8, stageRect.height - ttH - 8);
      }
      tt.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
    }

    function showMemberTooltip(member, clientX, clientY) {
      if (!refs || !member) return;
      const statusText = member.killed ? 'killed' : (member.status || 'waiting');
      const advanced = member.advanced;
      refs.tooltip.innerHTML = `
        <div class="csg-tt-head">
          <span class="csg-tt-name">${escapeHtml(member.name || member.id)}</span>
          <span class="csg-tt-badge">${escapeHtml(statusText)}</span>
        </div>
        ${advanced ? `<div class="csg-tt-model">${escapeHtml([providerLabel(member.provider), member.model, member.effort, member.role].filter(Boolean).join(' · '))}</div>
        <div class="csg-tt-metric-label">${formatCompact(Number(member.turns) || 0)} turns · ${formatCompact(nonCachedTokens(member))} new tokens</div>` : ''}
        ${!currentSnapshot?.blind && member.activity && !member.killed ? `<div class="csg-tt-activity">${escapeHtml(truncate(member.activity, 56))}</div>` : ''}
      `;
      refs.tooltip.classList.add('is-visible');
      positionTooltip(clientX, clientY);
    }

    function showEdgeTooltip(edge, clientX, clientY) {
      if (!refs || !edge) return;
      refs.tooltip.innerHTML = `
        <div class="csg-tt-head">
          <span class="csg-tt-name">${escapeHtml(edge.from)} → ${escapeHtml(edge.to)}</span>
        </div>
        <div class="csg-tt-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));">
          <div class="csg-tt-metric">
            <span class="csg-tt-metric-label">Direct @mentions</span>
            <span class="csg-tt-metric-val">${escapeHtml(String(edge.direct))}</span>
          </div>
          <div class="csg-tt-metric">
            <span class="csg-tt-metric-label">Via @all</span>
            <span class="csg-tt-metric-val">${escapeHtml(String(edge.viaAll))}</span>
          </div>
        </div>
      `;
      refs.tooltip.classList.add('is-visible');
      positionTooltip(clientX, clientY);
    }

    function hideTooltip() {
      if (!refs) return;
      refs.tooltip.classList.remove('is-visible');
    }

    function applyHoverDimming() {
      if (!refs) return;
      const focusNode = hoveredMember;
      const focusEdge = hoveredEdgeKey;
      const connectedNodes = new Set();

      if (focusEdge) {
        const parts = focusEdge.split('\u0000');
        connectedNodes.add(parts[0]);
        connectedNodes.add(parts[1]);
      } else if (focusNode && lastFrameData) {
        connectedNodes.add(focusNode);
        for (const e of lastFrameData.edges) {
          if (e.from === focusNode || e.to === focusNode) {
            connectedNodes.add(e.from);
            connectedNodes.add(e.to);
          }
        }
      }

      const dimmingActive = Boolean(focusNode || focusEdge);
      const edgeEls = refs.svg.querySelectorAll('.csg-edge-group');
      for (const el of edgeEls) {
        const key = el.getAttribute('data-edge-key');
        const from = el.getAttribute('data-from');
        const to = el.getAttribute('data-to');
        const match = focusEdge
          ? key === focusEdge
          : (focusNode ? (from === focusNode || to === focusNode) : true);
        el.classList.toggle('is-dimmed', dimmingActive && !match);
      }

      const nodeEls = refs.svg.querySelectorAll('.csg-node-group');
      for (const el of nodeEls) {
        const id = el.getAttribute('data-node-id');
        el.classList.toggle('is-dimmed', dimmingActive && !connectedNodes.has(id));
      }
    }

    /* ----------------------------------------------------------------------
     * Preview Strip Renderer
     * ---------------------------------------------------------------------- */

    function renderPreviewStrip(frame, palette) {
      if (!refs) return;
      const el = refs.preview;
      const msg = frame && frame.activeMessage ? frame.activeMessage : null;
      if (!msg) {
        el.disabled = true;
        el.classList.remove('is-clickable');
        el.removeAttribute('data-seq');
        el.innerHTML = frame && frame.totalMessages > 0
          ? '<span class="csg-preview-empty">Scrubbed to start (#0) — press Play or Step Forward to replay swarm messages.</span>'
          : '<span class="csg-preview-empty">No board messages yet — @mentions and broadcasts will animate live here.</span>';
        return;
      }

      const senderNode = frame.nodes.find((n) => n.id === msg.agent)
        || (frame.state && frame.state.members ? frame.state.members[msg.agent] : null);
      const color = providerColor(senderNode && senderNode.provider, palette);
      const recipText = frame.activeRecipientNames.length > 0
        ? frame.activeRecipientNames.join(', ')
        : `#${msg.channel || 'main'}`;
      const snippet = truncate(messageCaption(msg), 120);
      const firstTag = currentSnapshot?.advanced && Array.isArray(msg.tags) && msg.tags.length > 0 ? msg.tags[0] : '';

      el.disabled = false;
      el.classList.add('is-clickable');
      el.setAttribute('data-seq', String(msg.seq));
      el.title = 'Click to jump to this message on the Board';
      el.innerHTML = `
        <span class="csg-preview-seq">#${escapeHtml(String(msg.seq))}</span>
        <span class="csg-preview-route">
          <span class="csg-preview-dot" style="background:${escapeHtml(color)}"></span>
          <span>${escapeHtml(msg.agent)}</span>
          <span class="csg-preview-arrow">→</span>
          <span class="csg-preview-recip">${escapeHtml(recipText)}</span>
        </span>
        ${firstTag ? `<span class="csg-preview-tag">[${escapeHtml(firstTag)}]</span>` : ''}
        <span class="csg-preview-snippet">${escapeHtml(snippet)}</span>
        <span class="csg-preview-jump">Board ↗</span>
      `;
    }

    /* ----------------------------------------------------------------------
     * Main SVG Render Pipeline
     * ---------------------------------------------------------------------- */

    function renderHandoffs(frame) {
      const rows = frame.allMessages.map((msg) => {
        const mentions = [...(msg.all ? ['@all'] : []), ...(msg.mentions || []).map((name) => `@${name}`)];
        return [msg.seq, msg.agent, mentions.join(', ') || `#${msg.channel || 'main'}`, messageCaption(msg)];
      });
      const signature = JSON.stringify(rows);
      if (signature === handoffSignature) return;
      handoffSignature = signature;
      refs.handoffs.innerHTML = rows.length ? rows.map(([seq, agent, to, text]) =>
        `<li><button type="button" data-handoff="${Number(seq)}"><span class="csg-handoff-route"><strong>${escapeHtml(agent)}</strong> <span aria-hidden="true">→</span> ${escapeHtml(to)}</span><span class="csg-handoff-seq">#${Number(seq)}</span><span class="csg-handoff-text">${escapeHtml(text)}</span></button></li>`).join('')
        : '<li class="csg-handoff-empty">No handoffs yet.</li>';
    }

    function renderEdgesOnly(frame, palette) {
      const edgeLayer = refs.layerEdges;
      const activeLayer = refs.layerActiveEdges;
      while (edgeLayer.firstChild) edgeLayer.removeChild(edgeLayer.firstChild);
      while (activeLayer.firstChild) activeLayer.removeChild(activeLayer.firstChild);

      lastEdgeGeoms.clear();
      const reverseLookup = new Set(frame.edges.map((e) => `${e.from}\u0000${e.to}`));
      const maxWeight = frame.edges.reduce((m, e) => Math.max(m, e.weight), 1);
      const center = { x: viewW / 2, y: viewH / 2 };

      const nodeById = new Map(frame.nodes.map((n) => [n.id, n]));

      for (const edge of frame.edges) {
        const from = lastPositions.get(edge.from);
        const to = lastPositions.get(edge.to);
        if (from && to) lastEdgeGeoms.set(edge.key, computeEdgeGeometry(from, to, reverseLookup.has(`${edge.to}\u0000${edge.from}`), center));
      }
      const shown = frame.edges.filter((edge) => currentSnapshot?.advanced || frame.activeEdgeKeys.has(edge.key) ||
        edge.from === selectedMember || edge.to === selectedMember)
        .sort((a, b) => Number(frame.activeEdgeKeys.has(b.key)) - Number(frame.activeEdgeKeys.has(a.key)) || b.weight - a.weight);
      countLabels = placeEdgeCountLabels(shown, lastEdgeGeoms, lastPositions, viewW, viewH);

      for (const edge of frame.edges) {
        const geom = lastEdgeGeoms.get(edge.key);
        if (!geom) continue;

        const isActive = frame.activeEdgeKeys.has(edge.key);
        const sender = nodeById.get(edge.from);
        const accent = providerColor(sender && sender.provider, palette);
        const normW = Math.log2(edge.weight + 1) / Math.log2(maxWeight + 1);
        const strokeWidth = isActive ? clamp(2.4 + normW * 2.1, 2.5, 4.6) : clamp(1.5 + normW * 2.2, 1.5, 3.8);
        const strokeColor = isActive
          ? accent
          : (edge.onlyViaAll ? palette.edgeViaAll : palette.edgeBase);

        const g = createSvgEl('g', {
          class: 'csg-edge-group',
          'data-edge-key': edge.key,
          'data-from': edge.from,
          'data-to': edge.to,
        });

        // Subtle halo under active edge
        if (isActive) {
          g.appendChild(createSvgEl('path', {
            d: geom.d,
            fill: 'none',
            stroke: accent,
            'stroke-width': (strokeWidth + 4.5).toFixed(1),
            'stroke-linecap': 'round',
            opacity: '0.22',
          }));
        }

        // Main Bezier curve
        const pathAttrs = {
          class: 'csg-edge-path',
          d: geom.d,
          stroke: strokeColor,
          'stroke-width': strokeWidth.toFixed(1),
        };
        if (edge.onlyViaAll) {
          pathAttrs['stroke-dasharray'] = '5 4';
        }
        g.appendChild(createSvgEl('path', pathAttrs));

        // Crisp geometric arrowhead aligned to exact Bezier end tangent
        const headLen = isActive ? 9.5 : 8;
        const headHalf = isActive ? 4.4 : 3.7;
        const cos = Math.cos(geom.endAngle);
        const sin = Math.sin(geom.endAngle);
        const tipX = geom.end.x + cos * 1.5;
        const tipY = geom.end.y + sin * 1.5;
        const leftX = tipX - cos * headLen - sin * headHalf;
        const leftY = tipY - sin * headLen + cos * headHalf;
        const rightX = tipX - cos * headLen + sin * headHalf;
        const rightY = tipY - sin * headLen - cos * headHalf;

        g.appendChild(createSvgEl('polygon', {
          points: `${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}`,
          fill: strokeColor,
        }));

        const label = countLabels.get(edge.key);
        if (label) {
          g.appendChild(createSvgEl('rect', {
            x: label.x - label.w / 2, y: label.y - label.h / 2, width: label.w, height: label.h, rx: 8.5,
            fill: palette.countBg, stroke: isActive ? accent : palette.border,
          }));
          const text = createSvgEl('text', {
            x: label.x, y: label.y + 3.6, 'text-anchor': 'middle', 'font-size': '10', 'font-weight': '700',
            fill: palette.fg, 'pointer-events': 'none',
          });
          text.textContent = label.text;
          g.appendChild(text);
        }

        // Wide invisible hit path for effortless hover
        const hitPath = createSvgEl('path', {
          class: 'csg-edge-hit',
          d: geom.d,
        });
        hitPath.addEventListener('pointerenter', (ev) => {
          hoveredEdgeKey = edge.key;
          hoveredMember = null;
          applyHoverDimming();
          showEdgeTooltip(edge, ev.clientX, ev.clientY);
        });
        hitPath.addEventListener('pointermove', (ev) => {
          positionTooltip(ev.clientX, ev.clientY);
        });
        hitPath.addEventListener('pointerleave', () => {
          if (hoveredEdgeKey === edge.key) hoveredEdgeKey = null;
          applyHoverDimming();
          hideTooltip();
        });
        g.appendChild(hitPath);

        if (isActive) {
          activeLayer.appendChild(g);
        } else {
          edgeLayer.appendChild(g);
        }
      }
    }

    function renderFrame(renderOpts) {
      if (!refs || !rootEl) return;
      const animatePacket = Boolean(renderOpts && renderOpts.animatePacket);
      syncThemeAttr();
      const palette = resolvePalette();

      refs.svg.setAttribute('viewBox', `0 0 ${viewW} ${viewH}`);

      const frame = buildFrameData(currentSnapshot, cursor, {
        hideInactive,
        expandAll,
        isLive,
      });
      lastFrameData = frame;

      // Empty state
      const hasNodes = frame.nodes.length > 0;
      refs.empty.style.display = hasNodes ? 'none' : 'flex';
      // Compute layout
      lastPositions = computeLayout(
        frame.nodes,
        frame.edges,
        viewW,
        viewH,
        lastPositions,
        pinnedPositions,
        expandAll
      );

      // Render edges
      renderEdgesOnly(frame, palette);

      // Render nodes
      const nodeLayer = refs.layerNodes;
      while (nodeLayer.firstChild) nodeLayer.removeChild(nodeLayer.firstChild);

      for (const node of frame.nodes) {
        const pos = lastPositions.get(node.id);
        if (!pos) continue;

        const accent = providerColor(node.provider, palette);
        const isKilled = Boolean(node.killed || node.status === 'killed');
        const isWorking = !isKilled && node.status === 'working';
        const isSelected = selectedMember === node.id;
        const isActiveInMsg = frame.activeNodeIds.has(node.id);

        const g = createSvgEl('g', {
          class: 'csg-node-group',
          'data-node-id': node.id,
          transform: `translate(${pos.x.toFixed(1)} ${pos.y.toFixed(1)})`,
          opacity: isKilled ? '0.56' : '1',
        });

        const rx = pos.h / 2;

        // Provider outer glow ring when active or selected
        if (isActiveInMsg || isSelected) {
          g.appendChild(createSvgEl('rect', {
            x: (-pos.w / 2 - 4).toFixed(1),
            y: (-pos.h / 2 - 4).toFixed(1),
            width: (pos.w + 8).toFixed(1),
            height: (pos.h + 8).toFixed(1),
            rx: (rx + 4).toFixed(1),
            fill: 'none',
            stroke: accent,
            'stroke-width': isSelected ? 2 : 1.8,
            opacity: isSelected ? '0.68' : '0.45',
            filter: `url(#${refs.uid}-glow)`,
          }));
        }

        // Main pill container with provider-coded ring
        g.appendChild(createSvgEl('rect', {
          class: 'csg-node-pill',
          x: (-pos.w / 2).toFixed(1),
          y: (-pos.h / 2).toFixed(1),
          width: pos.w.toFixed(1),
          height: pos.h.toFixed(1),
          rx: rx.toFixed(1),
          fill: palette.card,
          stroke: isKilled ? palette.muted : accent,
          'stroke-width': isSelected ? 2.4 : (isActiveInMsg ? 2.1 : 1.65),
          'stroke-dasharray': isKilled ? '4 3' : null,
        }));

        // Subtle inner top sheen
        g.appendChild(createSvgEl('rect', {
          x: (-pos.w / 2 + 2).toFixed(1),
          y: (-pos.h / 2 + 2).toFixed(1),
          width: (pos.w - 4).toFixed(1),
          height: (pos.h - 4).toFixed(1),
          rx: (rx - 2).toFixed(1),
          fill: 'none',
          stroke: accent,
          'stroke-width': 0.75,
          opacity: isKilled ? '0.10' : palette.nodeSheenOpacity,
        }));

        // Left status indicator dot
        const dotX = -pos.w / 2 + 19;
        const dotY = 0;

        if (isWorking) {
          g.appendChild(createSvgEl('circle', {
            cx: dotX.toFixed(1),
            cy: dotY,
            r: 4.5,
            fill: palette.statusOk,
          }));
        } else if (isKilled) {
          g.appendChild(createSvgEl('circle', {
            cx: dotX.toFixed(1),
            cy: dotY,
            r: 4,
            fill: palette.muted,
            opacity: '0.65',
          }));
          g.appendChild(createSvgEl('line', {
            x1: (dotX - 5).toFixed(1),
            y1: -5,
            x2: (dotX + 5).toFixed(1),
            y2: 5,
            stroke: palette.statusErr,
            'stroke-width': 1.5,
            'stroke-linecap': 'round',
          }));
        } else {
          // Waiting: crisp hollow circle
          g.appendChild(createSvgEl('circle', {
            cx: dotX.toFixed(1),
            cy: dotY,
            r: 4.2,
            fill: palette.card,
            stroke: accent,
            'stroke-width': 1.8,
          }));
        }

        // Primary name label
        const textX = -pos.w / 2 + 32;
        const nameLabel = truncate(node.name || node.id, 18);
        const nameEl = createSvgEl('text', {
          x: textX.toFixed(1),
          y: node.advanced ? -3 : 4,
          'font-size': '12.5',
          'font-weight': '650',
          fill: isKilled ? palette.muted : palette.fg,
          'text-decoration': isKilled ? 'line-through' : null,
        });
        nameEl.textContent = nameLabel;
        g.appendChild(nameEl);

        // Secondary model / provider subtitle
        const subEl = createSvgEl('text', {
          x: textX.toFixed(1),
          y: 12,
          'font-size': '10',
          'font-weight': '500',
          fill: palette.muted,
        });
        subEl.textContent = shortModelLabel(node);
        if (node.advanced) g.appendChild(subEl);

        // @all N badge when Expand @all is OFF
        if (!expandAll && node.broadcastCount > 0) {
          const badgeText = `@all ${node.broadcastCount}`;
          const bw = Math.max(38, 12 + badgeText.length * 5.6);
          const bh = 17;
          const bx = pos.w / 2 - bw + 6;
          const by = -pos.h / 2 - 9;
          const badgeHighlight = frame.activeBroadcastPulseNode === node.id;

          g.appendChild(createSvgEl('rect', {
            x: bx.toFixed(1),
            y: by.toFixed(1),
            width: bw.toFixed(1),
            height: bh,
            rx: 8.5,
            fill: badgeHighlight ? accent : palette.card,
            stroke: accent,
            'stroke-width': 1.3,
          }));
          const bt = createSvgEl('text', {
            x: (bx + bw / 2).toFixed(1),
            y: (by + 11.5).toFixed(1),
            'text-anchor': 'middle',
            'font-size': '9.5',
            'font-weight': '700',
            fill: badgeHighlight ? '#ffffff' : accent,
            style: 'font-variant-numeric: tabular-nums;',
          });
          bt.textContent = badgeText;
          g.appendChild(bt);
        }

        // Pointer interactions: hover tooltip + drag / click select
        g.addEventListener('pointerenter', (ev) => {
          if (dragState) return;
          hoveredMember = node.id;
          hoveredEdgeKey = null;
          applyHoverDimming();
          showMemberTooltip(node, ev.clientX, ev.clientY);
        });
        g.addEventListener('pointermove', (ev) => {
          if (dragState) return;
          positionTooltip(ev.clientX, ev.clientY);
        });
        g.addEventListener('pointerleave', () => {
          if (hoveredMember === node.id) hoveredMember = null;
          applyHoverDimming();
          hideTooltip();
        });
        g.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          hideTooltip();
          const pt = clientToGraphCoords(ev.clientX, ev.clientY);
          const curPos = lastPositions.get(node.id);
          dragState = {
            kind: 'node',
            nodeId: node.id,
            el: g,
            startClientX: ev.clientX,
            startClientY: ev.clientY,
            offsetX: curPos.x - pt.x,
            offsetY: curPos.y - pt.y,
            moved: false,
          };
          try { refs.svg.setPointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
        });

        nodeLayer.appendChild(g);
      }

      applyViewportTransform();
      applyHoverDimming();
      updateToolbarState();
      renderPreviewStrip(frame, palette);
      renderHandoffs(frame);

      if (animatePacket && frame.activeMessage && !motion?.matches) {
        triggerPacketAnimation(frame, palette);
      }
    }

    /* ----------------------------------------------------------------------
     * Standalone Themed SVG Export
     * ---------------------------------------------------------------------- */

    function buildStandaloneSvg() {
      const frame = lastFrameData;
      if (!frame || !frame.nodes.length) return null;
      const palette = resolvePalette();

      const headerH = 44;
      const footerH = frame.activeMessage ? 40 : 12;
      const totalW = Math.round(viewW);
      const totalH = Math.round(viewH + headerH + footerH);
      const title = (frame.state && frame.state.title) ? frame.state.title : 'Cross-Swarm Graph';
      const stepLabel = frame.totalMessages > 0
        ? `${isLive ? 'Live' : 'Replay'} · #${frame.activeMessage ? frame.activeMessage.seq : 0} / #${frame.allMessages[frame.totalMessages - 1].seq}`
        : `${frame.nodes.length} members`;

      const nodeById = new Map(frame.nodes.map((n) => [n.id, n]));
      const reverseLookup = new Set(frame.edges.map((e) => `${e.from}\u0000${e.to}`));
      const maxWeight = frame.edges.reduce((m, e) => Math.max(m, e.weight), 1);
      const center = { x: viewW / 2, y: viewH / 2 };

      const parts = [];
      parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif">`);
      parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="${escapeXml(palette.bg)}"/>`);

      // Header bar
      parts.push(`<rect x="0" y="0" width="${totalW}" height="${headerH}" fill="${escapeXml(palette.toolbarBg || palette.card)}"/>`);
      parts.push(`<line x1="0" y1="${headerH}" x2="${totalW}" y2="${headerH}" stroke="${escapeXml(palette.border)}" stroke-width="1"/>`);
      parts.push(`<text x="18" y="27" font-size="14" font-weight="700" fill="${escapeXml(palette.fg)}">${escapeXml(truncate(title, 56))}</text>`);
      parts.push(`<text x="${totalW - 18}" y="27" text-anchor="end" font-size="12" font-weight="600" fill="${escapeXml(palette.muted)}">${escapeXml(stepLabel)}</text>`);

      parts.push(`<g transform="translate(0 ${headerH})">`);

      // Edges
      for (const edge of frame.edges) {
        const fromPos = lastPositions.get(edge.from);
        const toPos = lastPositions.get(edge.to);
        if (!fromPos || !toPos) continue;
        const hasReverse = reverseLookup.has(`${edge.to}\u0000${edge.from}`);
        const geom = computeEdgeGeometry(fromPos, toPos, hasReverse, center);
        const isActive = frame.activeEdgeKeys.has(edge.key);
        const sender = nodeById.get(edge.from);
        const accent = providerColor(sender && sender.provider, palette);
        const normW = Math.log2(edge.weight + 1) / Math.log2(maxWeight + 1);
        const strokeWidth = isActive ? clamp(2.4 + normW * 2.1, 2.5, 4.6) : clamp(1.5 + normW * 2.2, 1.5, 3.8);
        const strokeColor = isActive ? accent : (edge.onlyViaAll ? palette.edgeViaAll : palette.edgeBase);

        if (isActive) {
          parts.push(`<path d="${geom.d}" fill="none" stroke="${escapeXml(accent)}" stroke-width="${(strokeWidth + 4.5).toFixed(1)}" stroke-linecap="round" opacity="0.22"/>`);
        }
        parts.push(`<path d="${geom.d}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth.toFixed(1)}" stroke-linecap="round"${edge.onlyViaAll ? ' stroke-dasharray="5 4"' : ''}/>`);

        const headLen = isActive ? 9.5 : 8;
        const headHalf = isActive ? 4.4 : 3.7;
        const cos = Math.cos(geom.endAngle);
        const sin = Math.sin(geom.endAngle);
        const tipX = geom.end.x + cos * 1.5;
        const tipY = geom.end.y + sin * 1.5;
        const leftX = tipX - cos * headLen - sin * headHalf;
        const leftY = tipY - sin * headLen + cos * headHalf;
        const rightX = tipX - cos * headLen + sin * headHalf;
        const rightY = tipY - sin * headLen - cos * headHalf;
        parts.push(`<polygon points="${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}" fill="${escapeXml(strokeColor)}"/>`);

        const label = countLabels.get(edge.key);
        if (label) {
          parts.push(`<rect x="${label.x - label.w / 2}" y="${label.y - label.h / 2}" width="${label.w}" height="${label.h}" rx="8.5" fill="${escapeXml(palette.countBg)}" stroke="${escapeXml(isActive ? accent : palette.border)}"/>`);
          parts.push(`<text x="${label.x}" y="${label.y + 3.6}" text-anchor="middle" font-size="10" font-weight="700" fill="${escapeXml(palette.fg)}">${escapeXml(label.text)}</text>`);
        }
      }

      // Nodes
      for (const node of frame.nodes) {
        const pos = lastPositions.get(node.id);
        if (!pos) continue;
        const accent = providerColor(node.provider, palette);
        const isKilled = Boolean(node.killed || node.status === 'killed');
        const isWorking = !isKilled && node.status === 'working';
        const isActiveInMsg = frame.activeNodeIds.has(node.id);
        const rx = pos.h / 2;

        parts.push(`<g transform="translate(${pos.x.toFixed(1)} ${pos.y.toFixed(1)})" opacity="${isKilled ? '0.56' : '1'}">`);
        if (isActiveInMsg) {
          parts.push(`<rect x="${(-pos.w / 2 - 4).toFixed(1)}" y="${(-pos.h / 2 - 4).toFixed(1)}" width="${(pos.w + 8).toFixed(1)}" height="${(pos.h + 8).toFixed(1)}" rx="${(rx + 4).toFixed(1)}" fill="none" stroke="${escapeXml(accent)}" stroke-width="1.8" opacity="0.45"/>`);
        }
        parts.push(`<rect x="${(-pos.w / 2).toFixed(1)}" y="${(-pos.h / 2).toFixed(1)}" width="${pos.w.toFixed(1)}" height="${pos.h.toFixed(1)}" rx="${rx.toFixed(1)}" fill="${escapeXml(palette.card)}" stroke="${escapeXml(isKilled ? palette.muted : accent)}" stroke-width="${isActiveInMsg ? '2.1' : '1.65'}"${isKilled ? ' stroke-dasharray="4 3"' : ''}/>`);

        const dotX = -pos.w / 2 + 19;
        if (isWorking) {
          parts.push(`<circle cx="${dotX.toFixed(1)}" cy="0" r="8" fill="${escapeXml(palette.statusOk)}" opacity="0.22"/>`);
          parts.push(`<circle cx="${dotX.toFixed(1)}" cy="0" r="4.5" fill="${escapeXml(palette.statusOk)}"/>`);
        } else if (isKilled) {
          parts.push(`<circle cx="${dotX.toFixed(1)}" cy="0" r="4" fill="${escapeXml(palette.muted)}" opacity="0.65"/>`);
          parts.push(`<line x1="${(dotX - 5).toFixed(1)}" y1="-5" x2="${(dotX + 5).toFixed(1)}" y2="5" stroke="${escapeXml(palette.statusErr)}" stroke-width="1.5" stroke-linecap="round"/>`);
        } else {
          parts.push(`<circle cx="${dotX.toFixed(1)}" cy="0" r="4.2" fill="${escapeXml(palette.card)}" stroke="${escapeXml(accent)}" stroke-width="1.8"/>`);
        }

        const textX = -pos.w / 2 + 32;
        parts.push(`<text x="${textX.toFixed(1)}" y="${node.advanced ? -3 : 4}" font-size="12.5" font-weight="650" fill="${escapeXml(isKilled ? palette.muted : palette.fg)}"${isKilled ? ' text-decoration="line-through"' : ''}>${escapeXml(truncate(node.name || node.id, 18))}</text>`);
        if (node.advanced) parts.push(`<text x="${textX.toFixed(1)}" y="12" font-size="10" font-weight="500" fill="${escapeXml(palette.muted)}">${escapeXml(shortModelLabel(node))}</text>`);

        if (!expandAll && node.broadcastCount > 0) {
          const badgeText = `@all ${node.broadcastCount}`;
          const bw = Math.max(38, 12 + badgeText.length * 5.6);
          const bh = 17;
          const bx = pos.w / 2 - bw + 6;
          const by = -pos.h / 2 - 9;
          parts.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="8.5" fill="${escapeXml(palette.card)}" stroke="${escapeXml(accent)}" stroke-width="1.3"/>`);
          parts.push(`<text x="${(bx + bw / 2).toFixed(1)}" y="${(by + 11.5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="${escapeXml(accent)}">${escapeXml(badgeText)}</text>`);
        }
        parts.push('</g>');
      }

      parts.push('</g>');

      // Footer message bar
      if (frame.activeMessage) {
        const msg = frame.activeMessage;
        const fy = headerH + viewH;
        const recip = frame.activeRecipientNames.join(', ');
        const caption = `#${msg.seq}  ${msg.agent} → ${recip}:  ${truncate(messageCaption(msg), 96)}`;
        parts.push(`<rect x="0" y="${fy}" width="${totalW}" height="${footerH}" fill="${escapeXml(palette.toolbarBg || palette.card)}"/>`);
        parts.push(`<line x1="0" y1="${fy}" x2="${totalW}" y2="${fy}" stroke="${escapeXml(palette.border)}" stroke-width="1"/>`);
        parts.push(`<text x="18" y="${fy + 25}" font-size="11.5" font-weight="500" fill="${escapeXml(palette.muted)}">${escapeXml(caption)}</text>`);
      }

      parts.push('</svg>');
      return parts.join('\n');
    }

    function exportSvg() {
      const svgText = buildStandaloneSvg();
      if (!svgText) return;
      const swarmSlug = safeFilename(currentSwarmId || 'graph');
      const seq = lastFrameData && lastFrameData.activeMessage ? lastFrameData.activeMessage.seq : 0;
      const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      downloadBlob(blob, `cross-swarm-${swarmSlug}-seq${seq}.svg`);
    }

    /* ----------------------------------------------------------------------
     * Crisp 2x Canvas PNG Export (Zero Taint / Zero External Libs)
     * ---------------------------------------------------------------------- */

    function drawRoundedRect(ctx, x, y, w, h, r) {
      const radius = Math.min(r, w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.lineTo(x + w - radius, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
      ctx.lineTo(x + w, y + h - radius);
      ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
      ctx.lineTo(x + radius, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
      ctx.lineTo(x, y + radius);
      ctx.quadraticCurveTo(x, y, x + radius, y);
      ctx.closePath();
    }

    function exportPng() {
      const frame = lastFrameData;
      if (!frame || !frame.nodes.length || typeof document === 'undefined') return;
      const palette = resolvePalette();

      const dpr = 2;
      const headerH = 46;
      const footerH = frame.activeMessage ? 42 : 14;
      const totalW = Math.round(viewW);
      const totalH = Math.round(viewH + headerH + footerH);

      const canvas = document.createElement('canvas');
      canvas.width = totalW * dpr;
      canvas.height = totalH * dpr;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.scale(dpr, dpr);
      const fontStack = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

      // Background
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, totalW, totalH);

      // Header
      ctx.fillStyle = palette.toolbarBg || palette.card;
      ctx.fillRect(0, 0, totalW, headerH);
      ctx.strokeStyle = palette.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, headerH + 0.5);
      ctx.lineTo(totalW, headerH + 0.5);
      ctx.stroke();

      const title = (frame.state && frame.state.title) ? frame.state.title : 'Cross-Swarm Graph';
      const stepLabel = frame.totalMessages > 0
        ? `${isLive ? 'Live' : 'Replay'} · #${frame.activeMessage ? frame.activeMessage.seq : 0} / #${frame.allMessages[frame.totalMessages - 1].seq}`
        : `${frame.nodes.length} members`;

      ctx.font = `700 14px ${fontStack}`;
      ctx.fillStyle = palette.fg;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(truncate(title, 56), 18, headerH / 2);

      ctx.font = `600 12px ${fontStack}`;
      ctx.fillStyle = palette.muted;
      ctx.textAlign = 'right';
      ctx.fillText(stepLabel, totalW - 18, headerH / 2);

      // Graph body
      ctx.save();
      ctx.translate(0, headerH);

      const nodeById = new Map(frame.nodes.map((n) => [n.id, n]));
      const reverseLookup = new Set(frame.edges.map((e) => `${e.from}\u0000${e.to}`));
      const maxWeight = frame.edges.reduce((m, e) => Math.max(m, e.weight), 1);
      const center = { x: viewW / 2, y: viewH / 2 };

      // Draw non-active edges first, then active edges on top
      const sortedEdges = [...frame.edges].sort((a, b) => {
        const aa = frame.activeEdgeKeys.has(a.key) ? 1 : 0;
        const ba = frame.activeEdgeKeys.has(b.key) ? 1 : 0;
        return aa - ba;
      });

      for (const edge of sortedEdges) {
        const fromPos = lastPositions.get(edge.from);
        const toPos = lastPositions.get(edge.to);
        if (!fromPos || !toPos) continue;
        const hasReverse = reverseLookup.has(`${edge.to}\u0000${edge.from}`);
        const geom = computeEdgeGeometry(fromPos, toPos, hasReverse, center);
        const isActive = frame.activeEdgeKeys.has(edge.key);
        const sender = nodeById.get(edge.from);
        const accent = providerColor(sender && sender.provider, palette);
        const normW = Math.log2(edge.weight + 1) / Math.log2(maxWeight + 1);
        const strokeWidth = isActive ? clamp(2.4 + normW * 2.1, 2.5, 4.6) : clamp(1.5 + normW * 2.2, 1.5, 3.8);
        const strokeColor = isActive ? accent : (edge.onlyViaAll ? palette.edgeViaAll : palette.edgeBase);

        if (isActive) {
          ctx.save();
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.22;
          ctx.lineWidth = strokeWidth + 5;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(geom.start.x, geom.start.y);
          ctx.quadraticCurveTo(geom.ctrl.x, geom.ctrl.y, geom.end.x, geom.end.y);
          ctx.stroke();
          ctx.restore();
        }

        ctx.save();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = strokeWidth;
        ctx.lineCap = 'round';
        if (edge.onlyViaAll) ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(geom.start.x, geom.start.y);
        ctx.quadraticCurveTo(geom.ctrl.x, geom.ctrl.y, geom.end.x, geom.end.y);
        ctx.stroke();
        ctx.restore();

        // Arrowhead
        const headLen = isActive ? 9.5 : 8;
        const headHalf = isActive ? 4.4 : 3.7;
        const cos = Math.cos(geom.endAngle);
        const sin = Math.sin(geom.endAngle);
        const tipX = geom.end.x + cos * 1.5;
        const tipY = geom.end.y + sin * 1.5;
        ctx.fillStyle = strokeColor;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - cos * headLen - sin * headHalf, tipY - sin * headLen + cos * headHalf);
        ctx.lineTo(tipX - cos * headLen + sin * headHalf, tipY - sin * headLen - cos * headHalf);
        ctx.closePath();
        ctx.fill();

        // Active packet accent dot along the curve
        if (isActive) {
          const pktPt = evalQuadBezier(geom.start, geom.ctrl, geom.end, 0.72);
          ctx.save();
          ctx.fillStyle = accent;
          ctx.globalAlpha = 0.28;
          ctx.beginPath();
          ctx.arc(pktPt.x, pktPt.y, 8, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = accent;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(pktPt.x, pktPt.y, 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }

        const label = countLabels.get(edge.key);
        if (label) {
          drawRoundedRect(ctx, label.x - label.w / 2, label.y - label.h / 2, label.w, label.h, 8.5);
          ctx.fillStyle = palette.countBg;
          ctx.fill();
          ctx.strokeStyle = isActive ? accent : palette.border;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.font = `700 10px ${fontStack}`;
          ctx.fillStyle = palette.fg;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'alphabetic';
          ctx.fillText(label.text, label.x, label.y + 3.6);
        }
      }

      // Draw Nodes
      for (const node of frame.nodes) {
        const pos = lastPositions.get(node.id);
        if (!pos) continue;
        const accent = providerColor(node.provider, palette);
        const isKilled = Boolean(node.killed || node.status === 'killed');
        const isWorking = !isKilled && node.status === 'working';
        const isActiveInMsg = frame.activeNodeIds.has(node.id);
        const rx = pos.h / 2;

        ctx.save();
        ctx.translate(pos.x, pos.y);
        if (isKilled) ctx.globalAlpha = 0.56;

        if (isActiveInMsg) {
          ctx.save();
          drawRoundedRect(ctx, -pos.w / 2 - 4, -pos.h / 2 - 4, pos.w + 8, pos.h + 8, rx + 4);
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.42;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.restore();
        }

        // Pill body
        ctx.save();
        ctx.shadowColor = palette.pillShadow;
        ctx.shadowBlur = 12;
        ctx.shadowOffsetY = 3;
        drawRoundedRect(ctx, -pos.w / 2, -pos.h / 2, pos.w, pos.h, rx);
        ctx.fillStyle = palette.card;
        ctx.fill();
        ctx.restore();

        ctx.save();
        drawRoundedRect(ctx, -pos.w / 2, -pos.h / 2, pos.w, pos.h, rx);
        ctx.strokeStyle = isKilled ? palette.muted : accent;
        ctx.lineWidth = isActiveInMsg ? 2.1 : 1.65;
        if (isKilled) ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.restore();

        // Status dot
        const dotX = -pos.w / 2 + 19;
        if (isWorking) {
          ctx.save();
          ctx.fillStyle = palette.statusOk;
          ctx.globalAlpha = 0.22;
          ctx.beginPath();
          ctx.arc(dotX, 0, 8, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.arc(dotX, 0, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else if (isKilled) {
          ctx.fillStyle = palette.muted;
          ctx.beginPath();
          ctx.arc(dotX, 0, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = palette.statusErr;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(dotX - 5, -5);
          ctx.lineTo(dotX + 5, 5);
          ctx.stroke();
        } else {
          ctx.fillStyle = palette.card;
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(dotX, 0, 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }

        // Name + subtitle
        const textX = -pos.w / 2 + 32;
        const nameLabel = truncate(node.name || node.id, 18);
        ctx.font = `600 12.5px ${fontStack}`;
        ctx.fillStyle = isKilled ? palette.muted : palette.fg;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const nameY = node.advanced ? -6 : 0;
        ctx.fillText(nameLabel, textX, nameY);

        if (isKilled) {
          const nw = ctx.measureText(nameLabel).width;
          ctx.strokeStyle = palette.muted;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(textX, nameY);
          ctx.lineTo(textX + nw, nameY);
          ctx.stroke();
        }

        ctx.font = `500 10px ${fontStack}`;
        ctx.fillStyle = palette.muted;
        if (node.advanced) ctx.fillText(shortModelLabel(node), textX, 9.5);

        // @all N badge
        if (!expandAll && node.broadcastCount > 0) {
          const badgeText = `@all ${node.broadcastCount}`;
          const bw = Math.max(38, 12 + badgeText.length * 5.6);
          const bh = 17;
          const bx = pos.w / 2 - bw + 6;
          const by = -pos.h / 2 - 9;
          drawRoundedRect(ctx, bx, by, bw, bh, 8.5);
          ctx.fillStyle = palette.card;
          ctx.fill();
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.3;
          ctx.stroke();

          ctx.font = `700 9.5px ${fontStack}`;
          ctx.fillStyle = accent;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(badgeText, bx + bw / 2, by + bh / 2 + 0.5);
        }

        ctx.restore();
      }

      ctx.restore();

      // Footer message bar
      if (frame.activeMessage) {
        const msg = frame.activeMessage;
        const fy = headerH + viewH;
        const recip = frame.activeRecipientNames.join(', ');
        const caption = `#${msg.seq}  ${msg.agent} → ${recip}:  ${truncate(messageCaption(msg), 96)}`;
        ctx.fillStyle = palette.toolbarBg || palette.card;
        ctx.fillRect(0, fy, totalW, footerH);
        ctx.strokeStyle = palette.border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, fy + 0.5);
        ctx.lineTo(totalW, fy + 0.5);
        ctx.stroke();

        ctx.font = `500 11.5px ${fontStack}`;
        ctx.fillStyle = palette.muted;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(caption, 18, fy + footerH / 2);
      }

      const swarmSlug = safeFilename(currentSwarmId || 'graph');
      const seq = frame.activeMessage ? frame.activeMessage.seq : 0;
      const filename = `cross-swarm-${swarmSlug}-seq${seq}.png`;

      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob) => {
          if (blob) downloadBlob(blob, filename);
        }, 'image/png');
      } else {
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    }

    /* ----------------------------------------------------------------------
     * Event Wiring
     * ---------------------------------------------------------------------- */

    function bindEvents() {
      refs.btnReplay.addEventListener('click', () => {
        isLive = false;
        renderFrame({ animatePacket: false });
        refs.range.focus();
      });
      refs.btnMobileView.addEventListener('click', () => {
        const graph = rootEl.dataset.mobileGraph !== 'true';
        rootEl.dataset.mobileGraph = String(graph);
        refs.btnMobileView.textContent = graph ? 'View handoffs' : 'View graph';
      });
      refs.handoffs.addEventListener('click', (ev) => {
        const row = ev.target.closest('[data-handoff]');
        if (row) opts.onSelectSeq?.(Number(row.dataset.handoff));
      });
      rootEl.addEventListener('keydown', (ev) => {
        const menu = rootEl.querySelector('.csg-view-menu[open]');
        if (menu && ev.key === 'Escape') {
          ev.preventDefault();
          menu.open = false;
          menu.querySelector('summary').focus();
        }
      });
      refs.btnBack.addEventListener('click', () => stepBy(-1));
      refs.btnFwd.addEventListener('click', () => stepBy(1));
      refs.btnPlay.addEventListener('click', togglePlay);
      refs.btnLive.addEventListener('click', snapToLive);

      refs.btnSpeed.addEventListener('click', () => {
        speedIdx = (speedIdx + 1) % SPEEDS.length;
        updateToolbarState();
        if (isPlaying) scheduleNextReplayStep();
      });

      refs.range.addEventListener('input', () => {
        stopPlayback();
        const total = currentSnapshot && Array.isArray(currentSnapshot.messages) ? currentSnapshot.messages.length : 0;
        const val = clamp(Number(refs.range.value) || 0, 0, total);
        const forward = val > cursor;
        cursor = val;
        isLive = cursor >= total;
        if (isLive) unseenCount = 0;
        renderFrame({ animatePacket: forward && cursor > 0 });
      });

      refs.btnHideInactive.addEventListener('click', () => {
        hideInactive = !hideInactive;
        renderFrame({ animatePacket: false });
      });

      refs.btnExpandAll.addEventListener('click', () => {
        expandAll = !expandAll;
        renderFrame({ animatePacket: false });
      });

      refs.btnExportSvg.addEventListener('click', exportSvg);
      refs.btnExportPng.addEventListener('click', exportPng);
      refs.btnZoomIn.addEventListener('click', () => zoomAroundCenter(1.2));
      refs.btnZoomOut.addEventListener('click', () => zoomAroundCenter(1 / 1.2));
      refs.btnZoomFit.addEventListener('click', resetView);

      refs.preview.addEventListener('click', () => {
        const seqAttr = refs.preview.getAttribute('data-seq');
        if (!seqAttr) return;
        const seq = Number(seqAttr);
        const handler = typeof opts.onSelectSeq === 'function'
          ? opts.onSelectSeq
          : typeof opts.onSelectMessage === 'function'
            ? opts.onSelectMessage
            : null;
        if (Number.isFinite(seq) && handler) {
          handler(seq);
        }
      });

      // Keyboard shortcuts when graph panel is focused (never hijack interactive buttons/inputs)
      rootEl.addEventListener('keydown', (ev) => {
        const tag = ev.target?.tagName || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') {
          return;
        }
        if (ev.key === ' ') {
          ev.preventDefault();
          togglePlay();
        } else if (ev.key === 'ArrowLeft') {
          ev.preventDefault();
          stepBy(-1);
        } else if (ev.key === 'ArrowRight') {
          ev.preventDefault();
          stepBy(1);
        }
      });

      // Wheel zoom
      refs.svg.addEventListener('wheel', (ev) => {
        if (!lastFrameData || !lastFrameData.nodes.length) return;
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomAroundCenter(factor);
      }, { passive: false });

      // Pan background drag
      refs.svg.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || dragState) return;
        hideTooltip();
        dragState = {
          kind: 'pan',
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          startPanX: panX,
          startPanY: panY,
          moved: false,
        };
        refs.svg.classList.add('is-panning');
        try { refs.svg.setPointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
      });

      refs.svg.addEventListener('pointermove', (ev) => {
        if (!dragState) return;
        const dx = ev.clientX - dragState.startClientX;
        const dy = ev.clientY - dragState.startClientY;
        if (!dragState.moved && Math.hypot(dx, dy) > 4) {
          dragState.moved = true;
          if (dragState.kind === 'node' && dragState.el) {
            dragState.el.classList.add('is-dragging');
          }
        }
        if (!dragState.moved) return;

        if (dragState.kind === 'pan') {
          const rect = refs.svg.getBoundingClientRect();
          const scale = Math.min(rect.width / viewW, rect.height / viewH) || 1;
          panX = dragState.startPanX + dx / scale;
          panY = dragState.startPanY + dy / scale;
          applyViewportTransform();
        } else if (dragState.kind === 'node') {
          const pt = clientToGraphCoords(ev.clientX, ev.clientY);
          const pos = lastPositions.get(dragState.nodeId);
          if (pos) {
            const nx = pt.x + dragState.offsetX;
            const ny = pt.y + dragState.offsetY;
            pos.x = nx;
            pos.y = ny;
            pinnedPositions.set(dragState.nodeId, { x: nx, y: ny });
            dragState.el.setAttribute('transform', `translate(${nx.toFixed(1)} ${ny.toFixed(1)})`);
            if (lastFrameData) {
              renderEdgesOnly(lastFrameData, resolvePalette());
              applyHoverDimming();
            }
          }
        }
      });

      const endDrag = (ev) => {
        if (!dragState) return;
        const state = dragState;
        dragState = null;
        refs.svg.classList.remove('is-panning');
        if (state.el) state.el.classList.remove('is-dragging');
        try {
          if (ev && ev.pointerId !== undefined) refs.svg.releasePointerCapture(ev.pointerId);
        } catch (_) { /* ignore */ }

        if (state.kind === 'node' && !state.moved) {
          selectedMember = state.nodeId;
          renderFrame({ animatePacket: false });
          if (typeof opts.onSelectMember === 'function') {
            opts.onSelectMember(state.nodeId);
          }
        }
      };

      refs.svg.addEventListener('pointerup', endDrag);
      refs.svg.addEventListener('pointercancel', endDrag);

      // Responsive ResizeObserver for smooth 340px sidecar -> 1200px+ desktop aspect
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const w = entry.contentRect.width;
            const h = entry.contentRect.height;
            if (w < 60 || h < 60) continue;
            const nextW = w < 480 ? 600 : (w < 820 ? 780 : 940);
            const aspect = clamp(h / w, 0.48, 0.92);
            const nextH = Math.round(clamp(nextW * aspect, 360, 560));
            if (Math.abs(nextW - viewW) > 16 || Math.abs(nextH - viewH) > 16) {
              viewW = nextW;
              viewH = nextH;
              renderFrame({ animatePacket: false });
            }
          }
        });
        resizeObserver.observe(refs.stage);
      }

      // Watch host document theme attribute/class mutations so auto-theme updates immediately
      if (typeof MutationObserver !== 'undefined' && document.documentElement) {
        themeObserver = new MutationObserver(() => {
          if (!explicitTheme || explicitTheme === 'auto') {
            renderFrame({ animatePacket: false });
          }
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme', 'class', 'style'],
        });
      }
    }

    /* ----------------------------------------------------------------------
     * Public API Methods
     * ---------------------------------------------------------------------- */

    function destroy() {
      stopPlayback();
      if (animRaf) {
        cancelAnimationFrame(animRaf);
        animRaf = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (themeObserver) {
        themeObserver.disconnect();
        themeObserver = null;
      }
      activePackets = [];
      activePulses = [];
      dragState = null;
      hoveredMember = null;
      hoveredEdgeKey = null;
      if (container && rootEl && rootEl.parentNode === container) {
        container.removeChild(rootEl);
      }
      container = null;
      rootEl = null;
      refs = null;
    }

    function mount(containerEl, mountOpts) {
      if (!containerEl) return;
      ensureStyles();
      if (rootEl) destroy();

      container = containerEl;
      opts = mountOpts && typeof mountOpts === 'object' ? mountOpts : {};
      if (opts.theme) explicitTheme = opts.theme;

      rootEl = buildShell();
      handoffSignature = '';
      container.innerHTML = '';
      container.appendChild(rootEl);
      bindEvents();

      if (pendingSnapshot) {
        const snap = pendingSnapshot;
        pendingSnapshot = null;
        update(snap);
      } else if (currentSnapshot) {
        renderFrame({ animatePacket: false });
      } else {
        renderFrame({ animatePacket: false });
      }
    }

    function update(snapshot) {
      if (!rootEl) {
        pendingSnapshot = snapshot;
        return;
      }

      const prevTotal = currentSnapshot && Array.isArray(currentSnapshot.messages)
        ? currentSnapshot.messages.length
        : 0;
      const nextSwarmId = snapshot && snapshot.state ? snapshot.state.id : null;
      const nextMsgs = snapshot && Array.isArray(snapshot.messages) ? snapshot.messages : [];
      const nextTotal = nextMsgs.length;
      const latestSeq = nextTotal > 0 ? (nextMsgs[nextTotal - 1].seq || nextTotal) : 0;

      const switchedSwarm = Boolean(nextSwarmId && currentSwarmId && nextSwarmId !== currentSwarmId);
      const switchedBlind = Boolean(snapshot?.blind) !== Boolean(currentSnapshot?.blind);
      currentSnapshot = snapshot || null;
      if (switchedBlind || switchedSwarm) {
        hideTooltip();
        refs.tooltip.replaceChildren();
        hoveredMember = null;
        hoveredEdgeKey = null;
        selectedMember = null;
        pinnedPositions.clear();
        lastPositions.clear();
        activePackets = [];
        activePulses = [];
        refs.layerPackets.replaceChildren();
      }

      if (switchedSwarm || (!currentSwarmId && nextSwarmId)) {
        currentSwarmId = nextSwarmId;
        if (switchedSwarm) {
          stopPlayback();
          pinnedPositions.clear();
          lastPositions.clear();
          selectedMember = null;
          isLive = true;
          unseenCount = 0;
          cursor = nextTotal;
          lastAnimatedSeq = latestSeq;
          hasInitializedSwarm = true;
          renderFrame({ animatePacket: false });
          return;
        }
      }

      let shouldAnimate = false;

      if (isLive) {
        cursor = nextTotal;
        unseenCount = 0;
        if (hasInitializedSwarm && latestSeq > lastAnimatedSeq) {
          shouldAnimate = true;
        }
        lastAnimatedSeq = latestSeq;
      } else {
        if (nextTotal > prevTotal) {
          unseenCount += (nextTotal - prevTotal);
        }
        if (cursor > nextTotal) {
          cursor = nextTotal;
        }
      }

      hasInitializedSwarm = true;
      renderFrame({ animatePacket: shouldAnimate });
    }

    function setTheme(theme) {
      explicitTheme = theme || null;
      syncThemeAttr();
      if (rootEl) {
        renderFrame({ animatePacket: false });
      }
    }

    return { mount, update, setTheme, destroy };
  }

  const instance = createGraphInstance();

  return { api: instance, computeLayout, placeEdgeCountLabels };
})();

globalThis.CrossSwarmGraph = api;
export { computeLayout, placeEdgeCountLabels };
