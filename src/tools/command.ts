import { spawn } from 'node:child_process';
import path from 'node:path';
import type { ToolCallResult, ToolInputSchema, ToolSpec } from '../shared/types.js';
import { sanitizeToolName, truncate } from '../shared/util.js';

const MAX_OUTPUT = 64 * 1024;

export interface ParamDef {
  type?: 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  required?: boolean;
  enum?: (string | number)[];
  default?: string | number | boolean;
}

/**
 * A tool backed by a local command.
 *
 * - `command` as an array runs WITHOUT a shell. A whole-argument placeholder
 *   like "{{file}}" is replaced by that argument's value (never re-parsed).
 * - `command` as a string runs through the shell. Arguments are NOT spliced
 *   into the string; read them from env vars instead: "$AEXTING_ARG_FILE".
 *   Quote them ("$AEXTING_ARG_FILE") to avoid word splitting.
 *
 * Every call also gets the full args as JSON on stdin and in AEXTING_ARGS.
 */
export interface CommandToolDef {
  name: string;
  description?: string;
  command: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  params?: Record<string, ParamDef>;
}

export function commandToolSpec(def: CommandToolDef): ToolSpec {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, p] of Object.entries(def.params || {})) {
    properties[key] = {
      type: p.type || 'string',
      ...(p.description ? { description: p.description } : {}),
      ...(p.enum ? { enum: p.enum } : {}),
      ...(p.default !== undefined ? { default: p.default } : {}),
    };
    if (p.required) required.push(key);
  }
  const inputSchema: ToolInputSchema = {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    // Undeclared params: callers may pass any string args (exposed as env vars).
    ...(def.params ? {} : { additionalProperties: { type: 'string' } }),
  };
  const cmd = Array.isArray(def.command) ? def.command.join(' ') : def.command;
  return {
    name: sanitizeToolName(def.name),
    description: def.description || `Runs \`${cmd}\` on the provider's machine.`,
    inputSchema,
    timeoutMs: def.timeoutMs,
  };
}

function coerceArgs(def: CommandToolDef, args: Record<string, unknown>) {
  const out: Record<string, string> = {};
  if (!def.params) {
    // Undeclared tool: pass scalar args through as-is.
    for (const [k, v] of Object.entries(args)) {
      if (/^[\w-]+$/.test(k) && v !== null && v !== undefined && typeof v !== 'object') out[k] = String(v);
    }
    return out;
  }
  for (const [key, p] of Object.entries(def.params || {})) {
    let v = args[key] ?? p.default;
    if (v === undefined || v === null) {
      if (p.required) throw new Error(`Missing required argument "${key}"`);
      continue;
    }
    if (typeof v === 'object') throw new Error(`Argument "${key}" must be a ${p.type || 'string'}`);
    if (p.enum && !p.enum.map(String).includes(String(v))) {
      throw new Error(`Argument "${key}" must be one of: ${p.enum.join(', ')}`);
    }
    if ((p.type === 'number' || p.type === 'integer') && !Number.isFinite(Number(v))) {
      throw new Error(`Argument "${key}" must be a number`);
    }
    out[key] = String(v);
  }
  return out;
}

export async function runCommandTool(
  def: CommandToolDef,
  rawArgs: Record<string, unknown>,
  baseDir = process.cwd()
): Promise<ToolCallResult> {
  let args: Record<string, string>;
  try {
    args = coerceArgs(def, rawArgs);
  } catch (err: any) {
    return { ok: false, error: err.message };
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ...def.env, AEXTING_ARGS: JSON.stringify(args) };
  for (const [k, v] of Object.entries(args)) env[`AEXTING_ARG_${k.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`] = v;

  const cwd = def.cwd ? path.resolve(baseDir, def.cwd) : baseDir;
  const timeoutMs = def.timeoutMs || 120_000;

  let file: string;
  let argv: string[];
  let shell = false;
  if (Array.isArray(def.command)) {
    const parts = def.command.map((part) => {
      const m = /^\{\{\s*([\w-]+)\s*\}\}$/.exec(part);
      return m ? args[m[1]] : part;
    });
    // Drop placeholders for optional args that weren't provided.
    const filled = parts.filter((p): p is string => p !== undefined);
    [file, ...argv] = filled;
  } else {
    file = def.command;
    argv = [];
    shell = true;
  }

  return new Promise<ToolCallResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let killed = false;
    const child = spawn(file, argv, { cwd, env, shell, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT * 2) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT * 2) stderr += d.toString();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(args));

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `Failed to start command: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = [stdout.trim() && truncate(stdout.trim(), MAX_OUTPUT), stderr.trim() && `[stderr]\n${truncate(stderr.trim(), MAX_OUTPUT / 4)}`]
        .filter(Boolean)
        .join('\n\n');
      resolve({
        ok: !killed && code === 0,
        output: out || '(no output)',
        data: { exitCode: code },
        error: killed ? `Timed out after ${timeoutMs}ms` : code === 0 ? undefined : `Exited with code ${code}`,
      });
    });
  });
}
