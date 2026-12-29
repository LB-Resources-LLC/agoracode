import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from './board.mjs';

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_ENTRIES = 64;
const RESERVED_IDS = new Set(['agy', 'claude', 'codex', 'gemini', 'grok', 'opencode', 'human', 'mock', 'constructor', 'prototype']);
const METADATA_HOSTS = new Set(['metadata.google.internal', 'instance-data.ec2.internal', 'fd00:ec2::254', 'fd20:ce::254']);

export class ProviderConfigError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || RESERVED_IDS.has(id)) {
    throw new ProviderConfigError('Use a unique provider ID of up to 40 lowercase letters, numbers, or hyphens, starting with a letter.');
  }
}

function field(value, name, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ProviderConfigError(`${name} must be a nonempty string of at most ${maxLength} characters without control characters.`);
  }
  return value.trim();
}

function normalizeBaseUrl(value) {
  let url;
  try { url = new URL(field(value, 'base_url', 2048)); } catch {
    throw new ProviderConfigError('base_url must be an absolute HTTP(S) URL.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = /^(?:localhost|127\.0\.0\.1|::1)$/.test(hostname);
  const linkLocal = /^(?:169\.254\.|fe[89ab][0-9a-f]:|::ffff:a9fe:)/i.test(hostname);
  if (linkLocal || METADATA_HOSTS.has(hostname.replace(/\.$/, ''))) {
    throw new ProviderConfigError('base_url cannot target a link-local address or an instance metadata service.');
  }
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || /[?#]/.test(url.href)) {
    throw new ProviderConfigError('base_url requires HTTPS, or HTTP on loopback, without credentials, a query, or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

function normalizeEntry(id, raw) {
  validateId(id);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProviderConfigError('Provider configuration must be an object.');
  }
  const { type } = raw;
  const common = { id, type, label: field(raw.label ?? id, 'label', 100), model: field(raw.model, 'model', 200) };
  const supported = type === 'openai'
    ? ['id', 'type', 'label', 'model', 'base_url', 'api_key_env']
    : ['id', 'type', 'label', 'model', 'command', 'args', 'mode'];
  if (Object.keys(raw).some((key) => !supported.includes(key)) || (raw.id !== undefined && raw.id !== id)) {
    throw new ProviderConfigError('Provider entry contains an unsupported field or conflicting ID.');
  }

  if (type === 'openai') {
    const api_key_env = raw.api_key_env === undefined || raw.api_key_env === '' ? '' : field(raw.api_key_env, 'api_key_env', 128);
    const expected = `CROSS_SWARM_PROVIDER_${common.id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
    if (api_key_env && api_key_env !== expected) {
      throw new ProviderConfigError(`api_key_env must be ${expected} for provider ${common.id}.`);
    }
    return { ...common, base_url: normalizeBaseUrl(raw.base_url), api_key_env };
  }
  if (type !== 'cli') throw new ProviderConfigError('Provider type must be openai or cli.');

  const command = field(raw.command, 'command', 2048);
  if (!path.isAbsolute(command) && !/^[\w.-]+$/.test(command)) {
    throw new ProviderConfigError('command must be an absolute executable path or a name on PATH.');
  }
  if (process.platform === 'win32' && /\.(?:bat|cmd|ps1)$/i.test(command)) {
    throw new ProviderConfigError('Use a native executable on Windows, or invoke a trusted interpreter explicitly.');
  }
  const args = raw.args ?? [];
  if (!Array.isArray(args) || args.length > 64 || args.some((arg) =>
    typeof arg !== 'string' || arg.length > 2048 || /[\x00-\x1f\x7f]/.test(arg))) {
    throw new ProviderConfigError('args must be an array of at most 64 strings without control characters.');
  }
  const mode = raw.mode ?? 'read';
  if (mode !== 'read' && mode !== 'write') throw new ProviderConfigError('CLI mode must be read or write.');
  return { ...common, command, args, mode };
}

export function readProviderConfig(homeDir) {
  const filename = path.join(homeDir, 'providers.json');
  let raw;
  try {
    const info = statSync(filename);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw new Error();
    raw = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new ProviderConfigError('providers.json must be a readable JSON file under 256 KiB.');
  }
  if (!raw || !Array.isArray(raw.providers) || raw.providers.length > MAX_ENTRIES) {
    throw new ProviderConfigError('providers.json must contain a providers array of up to 64 entries.');
  }
  const entries = raw.providers.map((item) => normalizeEntry(item?.id, item));
  if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
    throw new ProviderConfigError('providers.json contains duplicate provider IDs.');
  }
  return entries;
}

export function updateProviderConfig(homeDir, id, data, { remove = false } = {}) {
  validateId(id);
  const entries = readProviderConfig(homeDir);
  const index = entries.findIndex((entry) => entry.id === id);
  if (remove) {
    if (index < 0) throw new ProviderConfigError('Configured provider not found.', 404);
    entries.splice(index, 1);
  } else {
    const entry = normalizeEntry(id, data);
    if (index >= 0) entries[index] = entry;
    else entries.push(entry);
  }
  const content = `${JSON.stringify({ providers: entries }, null, 2)}\n`;
  if (entries.length > MAX_ENTRIES || Buffer.byteLength(content) > MAX_CONFIG_BYTES) {
    throw new ProviderConfigError('providers.json would exceed its provider count or size limit.');
  }

  const filename = path.join(homeDir, 'providers.json');
  const temporary = `${filename}.${randomUUID()}.tmp`;
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    renameWithRetry(temporary, filename);
  } finally {
    try { unlinkSync(temporary); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}
