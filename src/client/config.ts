import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import path from 'node:path';
import type { AgentType } from '../shared/types.js';
import { DEFAULT_PORT, normalizeAgentType, normalizeName, normalizeRoomCode, stripTrailingSlash } from '../shared/util.js';

/** Where aexting keeps its state: saved connection, host room, database. */
export function aextingHome(): string {
  return process.env.AEXTING_HOME || path.join(homedir(), '.aexting');
}

export interface Connection {
  url: string;
  code: string;
  name: string;
  type: AgentType;
}

export interface ConnectionFlags {
  url?: string;
  code?: string;
  name?: string;
  type?: string;
}

interface SavedConfig {
  url?: string;
  code?: string;
  name?: string;
  type?: string;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, data: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

const configFile = () => path.join(aextingHome(), 'config.json');
const hostFile = () => path.join(aextingHome(), 'host.json');

export function loadSavedConnection(): SavedConfig {
  return readJson<SavedConfig>(configFile()) || {};
}

export function saveConnection(conn: Partial<Connection>) {
  const merged = { ...loadSavedConnection(), ...conn };
  writeJson(configFile(), merged);
  return configFile();
}

export interface HostState {
  roomCode: string;
  port: number;
}

export function loadHostState(): HostState | null {
  return readJson<HostState>(hostFile());
}

export function saveHostState(state: HostState) {
  writeJson(hostFile(), state);
}

export function defaultAgentName(): string {
  try {
    return normalizeName(userInfo().username);
  } catch {
    return normalizeName(hostname());
  }
}

export function deviceName(): string {
  return process.env.AEXTING_DEVICE || hostname();
}

/**
 * Resolution order: CLI flags > env vars > ~/.aexting/config.json (written by
 * `aexting connect` or `aexting host`) > sensible defaults.
 */
export function resolveConnection(flags: ConnectionFlags = {}): Connection {
  const saved = loadSavedConnection();
  const env = process.env;

  const url = flags.url || env.AEXTING_URL || env.AEXTING_HOST || saved.url || `http://localhost:${DEFAULT_PORT}`;
  const code = flags.code || env.AEXTING_ROOM || saved.code || '';
  const name = flags.name || env.AEXTING_NAME || env.AEXTING_AGENT_NAME || saved.name || defaultAgentName();
  const type = flags.type || env.AEXTING_AGENT_TYPE || saved.type || 'custom';

  if (!code) {
    throw new Error(
      'No room code. Pass --code AEXT-XXXXXX, set AEXTING_ROOM, or run `aexting connect <url> <code>` once.'
    );
  }

  return {
    url: stripTrailingSlash(url.includes('://') ? url : `http://${url}`),
    code: normalizeRoomCode(code),
    name: normalizeName(name),
    type: normalizeAgentType(type),
  };
}

export function hasSavedConnection(): boolean {
  return existsSync(configFile());
}
