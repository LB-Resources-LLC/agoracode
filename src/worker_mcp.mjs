import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const PROFILE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;
const RECURSIVE = /cross[-_\s]?swarm|x[-_\s]?swarm|mcp[_-]server\.mjs|agoracode/i;
const BLOCKED_ENV = /^(?:AWS_|GITHUB_|GH_|NPM_|DOCKER_|SSH_|PG|DATABASE_|CROSS_SWARM_|PATH$|PATHEXT$|SYSTEMROOT$|COMSPEC$|HOME$|USERPROFILE$|TEMP$|TMP$)/i;

function refersToSwarm(value) {
  if (RECURSIVE.test(value)) return true;
  if (!path.isAbsolute(value)) return false;
  try {
    return RECURSIVE.test(realpathSync.native(value));
  } catch {
    return false;
  }
}

function readProfiles(homeDir) {
  const file = path.join(homeDir, 'worker-mcp.json');
  try {
    if (!lstatSync(file).isFile()) throw new Error('Worker MCP profiles require a regular operator-owned file.');
    const { profiles } = JSON.parse(readFileSync(file, 'utf8'));
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('Expected a profiles object');
    return profiles;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot load worker-mcp.json. Expected named operator-owned profiles.');
  }
}

export function listWorkerMcpProfiles(homeDir) {
  try {
    return Object.entries(readProfiles(homeDir))
      .filter(([id, profile]) => PROFILE_ID.test(id) && profile && typeof profile === 'object')
      .map(([id, profile]) => ({ id, read_safe: profile.read_safe === true }));
  } catch {
    return [];
  }
}

export function resolveWorkerMcp({ allowMcp = [], homeDir, mode, provider, source = process.env }) {
  if (!Array.isArray(allowMcp) || allowMcp.some((id) => typeof id !== 'string' || !PROFILE_ID.test(id))) {
    throw new Error('allow_mcp must be an array of named profile IDs.');
  }
  if (allowMcp.length && !['claude', 'codex'].includes(provider)) {
    throw new Error(`Worker MCP profiles are unsupported by ${provider}.`);
  }

  const profiles = readProfiles(homeDir);
  const secretNames = new Set(Object.values(profiles).flatMap((profile) =>
    Array.isArray(profile?.env) ? profile.env.filter((name) => typeof name === 'string').map((name) => name.toUpperCase()) : []));
  const servers = Object.create(null);
  for (const id of new Set(allowMcp)) {
    const profile = Object.hasOwn(profiles, id) ? profiles[id] : null;
    if (!profile || typeof profile.command !== 'string' || !profile.command.trim() || profile.command.includes('\0') ||
        !Array.isArray(profile.args ?? []) || (profile.args ?? []).some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
        !Array.isArray(profile.env ?? []) || (profile.env ?? []).some((name) => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      throw new Error(`Invalid or missing worker MCP profile ${id}.`);
    }
    if ([id, profile.command, ...(profile.args ?? [])].some(refersToSwarm)) {
      throw new Error(`Recursive worker MCP profile ${id} is forbidden.`);
    }
    if (mode !== 'write' && profile.read_safe !== true) throw new Error(`Worker MCP profile ${id} requires write mode.`);
    const env = Object.create(null);
    env.CROSS_SWARM_DEPTH = '1';
    for (const name of profile.env ?? []) {
      if (BLOCKED_ENV.test(name)) throw new Error(`Worker MCP profile ${id} declares a blocked environment variable.`);
      const key = Object.keys(source).find((entry) => process.platform === 'win32' ? entry.toUpperCase() === name.toUpperCase() : entry === name);
      if (key && typeof source[key] === 'string') env[name] = source[key];
    }
    servers[id] = { command: profile.command, args: profile.args ?? [], env };
  }
  return { servers, secretNames };
}

export function readCodexWindowsSandbox(source = process.env) {
  if (process.platform !== 'win32') return '';
  const codexHome = source.CODEX_HOME || path.join(homedir(), '.codex');
  const file = path.join(codexHome, 'config.toml');
  try {
    const content = readFileSync(file, 'utf8');
    let inWindows = false;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inWindows = line === '[windows]';
        continue;
      }
      if (!inWindows) continue;
      const match = /^sandbox\s*=\s*"(elevated|unelevated)"$/.exec(line);
      if (match) return match[1];
    }
  } catch {
    return '';
  }
  return '';
}

export function codexMcpArgs(servers, { windowsSandbox = readCodexWindowsSandbox() } = {}) {
  const config = ['--ignore-user-config', '--disable', 'apps', '--disable', 'plugins', '-c', 'mcp_servers={}'];
  if (windowsSandbox === 'elevated' || windowsSandbox === 'unelevated') {
    config.push('-c', `windows.sandbox=${JSON.stringify(windowsSandbox)}`);
  }
  for (const [id, { command, args, env }] of Object.entries(servers)) {
    const name = `mcp_servers.${id}`;
    const quoted = (value) => JSON.stringify(value).replaceAll('\x7f', '\\u007f');
    config.push('-c', `${name}.command=${quoted(command)}`, '-c', `${name}.args=[${args.map(quoted).join(',')}]`);
    const values = Object.entries(env).map(([key, value]) => `${key}=${quoted(value)}`).join(',');
    if (values) config.push('-c', `${name}.env={${values}}`);
  }
  return config;
}

export function claudeAllowedTools(mode, servers) {
  const mcpTools = Object.keys(servers).map((id) => `mcp__${id}__*`);
  const tools = mode === 'write' ? ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', ...mcpTools] : mcpTools;
  return tools.length ? ['--allowedTools', tools.join(',')] : [];
}

export async function withClaudeMcpConfig(mode, servers, run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cross-swarm-claude-'));
  try {
    const file = path.join(directory, 'mcp.json');
    await writeFile(file, JSON.stringify({ mcpServers: servers }), { flag: 'wx', mode: 0o600 });
    return await run(['--strict-mcp-config', '--mcp-config', file, ...claudeAllowedTools(mode, servers)]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
