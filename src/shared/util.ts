import { randomInt } from 'node:crypto';
import type { AgentType } from './types.js';

export const DEFAULT_PORT = 7331;
export const ONLINE_WINDOW_MS = 60_000;

export const AGENT_TYPES: AgentType[] = [
  'claude',
  'antigravity',
  'opencode',
  'cursor',
  'codex',
  'aider',
  'custom',
  'human',
];

/** '@Claude ' -> '@claude', 'bob' -> '@bob'. */
export function normalizeName(raw: string): string {
  const trimmed = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (!trimmed || trimmed === '@') return '@agent';
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
}

export function normalizeRecipient(raw: string | undefined): string {
  if (!raw) return '@all';
  const n = normalizeName(raw);
  return n === '@all' || n === '@everyone' ? '@all' : n;
}

export function normalizeAgentType(raw: unknown): AgentType {
  const t = String(raw ?? '').toLowerCase() as AgentType;
  return AGENT_TYPES.includes(t) ? t : 'custom';
}

/** Room codes double as the room's shared secret, so use a CSPRNG. */
export function generateRoomCode(length = 6): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'AEXT-';
  for (let i = 0; i < length; i++) code += chars[randomInt(chars.length)];
  return code;
}

export function normalizeRoomCode(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase();
}

/** Tool names travel through MCP, shells and URLs: keep them boring. */
export function sanitizeToolName(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`;
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
