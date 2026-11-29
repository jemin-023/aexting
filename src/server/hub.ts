import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { WebSocket } from 'ws';
import type { AextingDatabase } from './db.js';
import type {
  ActivityEvent,
  ActivityKind,
  AgentType,
  Message,
  SharedTool,
  ToolCallResult,
  ToolSpec,
  WSClientMessage,
  WSServerMessage,
} from '../shared/types.js';
import {
  ONLINE_WINDOW_MS,
  normalizeAgentType,
  normalizeName,
  normalizeRoomCode,
  sanitizeToolName,
} from '../shared/util.js';

const ACTIVITY_LIMIT = 500;
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const MAX_TOOL_TIMEOUT_MS = 15 * 60_000;
const MAX_TOOLS_PER_CONN = 200;

interface WsConn {
  kind: 'ws';
  id: string;
  ws: WebSocket;
  isAlive: boolean;
  agentName?: string;
  agentType?: AgentType;
  device?: string;
}

interface SseConn {
  kind: 'sse';
  id: string;
  res: Response;
  agentName: string;
  observer: boolean;
}

interface ToolEntry {
  tool: SharedTool;
  conn: WsConn;
}

interface PendingCall {
  resolve: (r: ToolCallResult) => void;
  timer: NodeJS.Timeout;
  conn: WsConn;
}

/**
 * The realtime core of a room: live connections, message fan-out, the shared
 * tool registry (RPC routed between devices) and the activity feed.
 */
export class RoomHub {
  private sockets = new Set<WsConn>();
  private sse = new Map<string, SseConn>();
  private tools = new Map<string, ToolEntry>();
  private pending = new Map<string, PendingCall>();
  private activity: ActivityEvent[] = [];
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(
    private db: AextingDatabase,
    public readonly roomCode: string,
    private hostName: string
  ) {}

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start() {
    // WS keep-alive: drop sockets that stop answering pings.
    const ping = setInterval(() => {
      for (const c of this.sockets) {
        if (!c.isAlive) {
          c.ws.terminate();
          continue;
        }
        c.isAlive = false;
        try {
          c.ws.ping();
        } catch {
          // closed concurrently
        }
      }
    }, 30_000);
    // Presence: REST/MCP agents that stopped heart-beating go offline.
    const sweep = setInterval(() => this.sweepPresence(), 15_000);
    // SSE keep-alive comments so proxies (Cloudflare) don't cut the stream.
    const sseKeepAlive = setInterval(() => {
      for (const [id, c] of this.sse) {
        try {
          c.res.write(': keep-alive\n\n');
        } catch {
          this.sse.delete(id);
        }
      }
    }, 25_000);
    for (const t of [ping, sweep, sseKeepAlive]) {
      t.unref();
      this.timers.push(t);
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'Host shutting down' });
      this.pending.delete(id);
    }
    for (const c of this.sockets) c.ws.terminate();
    this.sockets.clear();
    for (const c of this.sse.values()) {
      try {
        c.res.end();
      } catch {
        // ignore
      }
    }
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  addSocket(ws: WebSocket) {
    const conn: WsConn = { kind: 'ws', id: randomUUID(), ws, isAlive: true };
    this.sockets.add(conn);

    ws.on('pong', () => {
      conn.isAlive = true;
      if (conn.agentName && !this.stopped) this.db.updateAgentHeartbeat(this.roomCode, conn.agentName);
    });

    ws.on('message', (raw) => {
      if (this.stopped) return;
      let payload: WSClientMessage;
      try {
        payload = JSON.parse(raw.toString());
      } catch {
        this.send(conn, { type: 'error', error: 'Invalid JSON message' });
        return;
      }
      try {
        this.handleSocketMessage(conn, payload);
      } catch (err: any) {
        this.send(conn, { type: 'error', error: err?.message || 'Internal error' });
      }
    });

    ws.on('close', () => this.dropSocket(conn));
    ws.on('error', () => this.dropSocket(conn));
  }

  addSse(res: Response, rawName: string, observer: boolean) {
    const conn: SseConn = {
      kind: 'sse',
      id: randomUUID(),
      res,
      agentName: normalizeName(rawName),
      observer,
    };
    this.sse.set(conn.id, conn);
    res.write(`data: ${JSON.stringify({ type: 'connected', roomCode: this.roomCode, agentName: conn.agentName })}\n\n`);
    return () => this.sse.delete(conn.id);
  }

  private dropSocket(conn: WsConn) {
    if (!this.sockets.delete(conn) || this.stopped) return;

    // Fail any calls waiting on this provider, then unshare its tools.
    for (const [id, p] of this.pending) {
      if (p.conn === conn) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, error: 'Tool provider disconnected' });
        this.pending.delete(id);
      }
    }
    const removed = this.removeToolsFor(conn);
    if (removed.length) {
      this.recordActivity('tool_unshared', conn.agentName || '?', `stopped sharing ${removed.join(', ')}`);
      this.broadcast({ type: 'tools_updated', tools: this.listTools() });
    }

    if (conn.agentName && !this.hasLiveConnection(conn.agentName)) {
      this.db.updateAgentHeartbeat(this.roomCode, conn.agentName, 'offline');
      this.broadcast({ type: 'agent_status', name: conn.agentName, status: 'offline' });
      this.recordActivity('leave', conn.agentName, 'disconnected');
    }
  }

  hasLiveConnection(name: string): boolean {
    for (const c of this.sockets) {
      if (c.agentName === name && c.ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  private send(conn: WsConn, payload: WSServerMessage) {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    try {
      conn.ws.send(JSON.stringify(payload));
    } catch {
      // closed concurrently
    }
  }

  // -------------------------------------------------------------------------
  // Socket protocol
  // -------------------------------------------------------------------------

  private handleSocketMessage(conn: WsConn, payload: WSClientMessage) {
    if (payload.type === 'ping') {
      this.send(conn, { type: 'pong' });
      return;
    }

    if (payload.type === 'join') {
      if (normalizeRoomCode(payload.roomCode) !== this.roomCode) {
        this.send(conn, { type: 'error', error: 'Invalid room code.' });
        conn.ws.close(4001, 'invalid room code');
        return;
      }
      const agent = this.db.upsertAgent(
        this.roomCode,
        payload.name,
        normalizeAgentType(payload.agentType),
        payload.status && payload.status !== 'offline' ? payload.status : 'idle',
        payload.currentTask
      );
      conn.agentName = agent.name;
      conn.agentType = agent.agentType;
      conn.device = payload.device;

      this.send(conn, {
        type: 'welcome',
        agent,
        room: this.db.getRoom(this.roomCode) || {
          code: this.roomCode,
          hostName: this.hostName,
          createdAt: Date.now(),
        },
        agents: this.db.getAgents(this.roomCode),
        context: this.db.getAllContext(this.roomCode),
        recentMessages: this.db.getMessages(this.roomCode, {
          forAgent: agent.name,
          includeAllPrivateForObserver: agent.agentType === 'human',
          limit: 100,
        }),
        tools: this.listTools(),
        activity: this.getActivity(100),
      });
      this.announceJoin(agent, conn);
      return;
    }

    if (!conn.agentName) {
      this.send(conn, { type: 'error', error: 'Send a join message first.' });
      return;
    }
    const me = conn.agentName;
    this.db.updateAgentHeartbeat(this.roomCode, me);

    switch (payload.type) {
      case 'message': {
        if (!payload.content) return;
        const msg = this.db.saveMessage(
          this.roomCode,
          me,
          conn.agentType || 'custom',
          payload.to || '@all',
          String(payload.content),
          payload.tags || []
        );
        this.dispatchMessage(msg);
        return;
      }
      case 'status':
        this.setStatus(me, payload.status, payload.currentTask);
        return;
      case 'context_set': {
        const item = this.db.setContext(this.roomCode, payload.key, payload.section || 'general', String(payload.content), me);
        this.contextChanged(item, me);
        return;
      }
      case 'context_append': {
        const item = this.db.appendContext(this.roomCode, payload.key, payload.section || 'general', String(payload.entry), me);
        this.contextChanged(item, me);
        return;
      }
      case 'share_tools':
        this.shareTools(conn, payload.tools || []);
        return;
      case 'unshare_tools': {
        const names = new Set((payload.names || []).map(sanitizeToolName));
        const removed = this.removeToolsFor(conn, (t) => names.has(t.name));
        if (removed.length) {
          this.recordActivity('tool_unshared', me, `stopped sharing ${removed.join(', ')}`);
          this.broadcast({ type: 'tools_updated', tools: this.listTools() });
        }
        return;
      }
      case 'tool_result': {
        const p = this.pending.get(payload.callId);
        if (!p || p.conn !== conn) return; // only the provider may answer
        clearTimeout(p.timer);
        this.pending.delete(payload.callId);
        p.resolve(payload.result || { ok: false, error: 'Empty tool result' });
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Agents, presence, messages, context
  // -------------------------------------------------------------------------

  announceJoin(agent: { name: string; agentType: AgentType }, except?: WsConn) {
    const full = this.db.getAgent(this.roomCode, agent.name);
    if (full) this.broadcast({ type: 'agent_joined', agent: full }, except);
    this.recordActivity('join', agent.name, `joined as ${agent.agentType}`);
  }

  setStatus(name: string, status: any, currentTask?: string) {
    const normalized = normalizeName(name);
    const prev = this.db.getAgent(this.roomCode, normalized);
    const effective = status ?? (prev?.status === 'offline' ? 'idle' : undefined);
    this.db.updateAgentHeartbeat(this.roomCode, normalized, effective, currentTask);
    const next = this.db.getAgent(this.roomCode, normalized);
    if (!next) return;
    this.broadcast({ type: 'agent_status', name: normalized, status: next.status, currentTask: next.currentTask });
    if (!prev || prev.status !== next.status || prev.currentTask !== next.currentTask) {
      this.recordActivity('status', normalized, next.currentTask ? `${next.status}: ${next.currentTask}` : next.status);
    }
  }

  /** Agents that only use REST/MCP heartbeats go offline when they stop. */
  sweepPresence() {
    const now = Date.now();
    for (const a of this.db.getAgents(this.roomCode)) {
      if (a.status === 'offline') continue;
      if (now - a.lastSeen < ONLINE_WINDOW_MS) continue;
      if (this.hasLiveConnection(a.name)) continue;
      this.db.updateAgentHeartbeat(this.roomCode, a.name, 'offline');
      this.broadcast({ type: 'agent_status', name: a.name, status: 'offline', currentTask: a.currentTask });
      this.recordActivity('leave', a.name, 'went offline (no heartbeat)');
    }
  }

  contextChanged(item: any, by: string) {
    this.broadcast({ type: 'context_updated', item, updatedBy: by });
    this.recordActivity('context', by, `updated "${item.key}" (v${item.version})`);
  }

  contextDeleted(key: string, by: string) {
    this.broadcast({ type: 'context_deleted', key });
    this.recordActivity('context', by, `deleted "${key}"`);
  }

  dispatchMessage(message: Message) {
    const data = JSON.stringify({ type: 'message', message });
    const canSee = (name: string | undefined, observer: boolean) =>
      !message.isPrivate || observer || name === message.senderName || name === message.recipientName;

    for (const c of this.sockets) {
      if (!c.agentName || c.ws.readyState !== WebSocket.OPEN) continue;
      if (!canSee(c.agentName, c.agentType === 'human')) continue;
      try {
        c.ws.send(data);
      } catch {
        // closed concurrently
      }
    }
    for (const [id, c] of this.sse) {
      if (!canSee(c.agentName, c.observer)) continue;
      try {
        c.res.write(`data: ${data}\n\n`);
      } catch {
        this.sse.delete(id);
      }
    }
  }

  broadcast(payload: WSServerMessage, except?: WsConn) {
    const data = JSON.stringify(payload);
    for (const c of this.sockets) {
      if (c === except || !c.agentName || c.ws.readyState !== WebSocket.OPEN) continue;
      try {
        c.ws.send(data);
      } catch {
        // closed concurrently
      }
    }
    for (const [id, c] of this.sse) {
      try {
        c.res.write(`data: ${data}\n\n`);
      } catch {
        this.sse.delete(id);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Activity feed
  // -------------------------------------------------------------------------

  recordActivity(kind: ActivityKind, actor: string, summary: string, ok?: boolean) {
    const event: ActivityEvent = { id: randomUUID(), kind, actor, summary, timestamp: Date.now(), ok };
    this.activity.push(event);
    if (this.activity.length > ACTIVITY_LIMIT) this.activity.splice(0, this.activity.length - ACTIVITY_LIMIT);
    this.broadcast({ type: 'activity', event });
    return event;
  }

  getActivity(limit = 100): ActivityEvent[] {
    return this.activity.slice(-limit);
  }

  // -------------------------------------------------------------------------
  // Shared tools: any connected device can share tools, any agent can call
  // them; the host just routes the call to the provider's socket.
  // -------------------------------------------------------------------------

  private shareTools(conn: WsConn, specs: ToolSpec[]) {
    const provider = conn.agentName!;
    const added: string[] = [];
    let owned = [...this.tools.values()].filter((e) => e.conn === conn).length;

    for (const spec of specs) {
      const name = sanitizeToolName(spec?.name);
      if (!name) continue;
      const id = `${provider}/${name}`;
      const existing = this.tools.get(id);
      if (!existing && owned >= MAX_TOOLS_PER_CONN) break;
      if (!existing) owned++;

      const timeout = Number(spec.timeoutMs) || DEFAULT_TOOL_TIMEOUT_MS;
      this.tools.set(id, {
        conn,
        tool: {
          id,
          name,
          description: String(spec.description || '').slice(0, 2000),
          inputSchema:
            spec.inputSchema && typeof spec.inputSchema === 'object'
              ? { ...spec.inputSchema, type: 'object' }
              : { type: 'object', properties: {} },
          timeoutMs: Math.min(Math.max(timeout, 1_000), MAX_TOOL_TIMEOUT_MS),
          provider,
          providerType: conn.agentType || 'custom',
          device: conn.device,
          registeredAt: Date.now(),
          calls: existing?.tool.calls ?? 0,
        },
      });
      added.push(name);
    }

    if (added.length) {
      this.recordActivity('tool_shared', provider, `shared ${added.join(', ')}`);
      this.broadcast({ type: 'tools_updated', tools: this.listTools() });
    }
  }

  private removeToolsFor(conn: WsConn, filter: (t: SharedTool) => boolean = () => true): string[] {
    const removed: string[] = [];
    for (const [id, e] of this.tools) {
      if (e.conn === conn && filter(e.tool)) {
        this.tools.delete(id);
        removed.push(e.tool.name);
      }
    }
    return removed;
  }

  listTools(): SharedTool[] {
    return [...this.tools.values()].map((e) => e.tool).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Accepts '@provider/name', 'provider/name' or a bare unique 'name'. */
  resolveTool(ref: string): { tool?: SharedTool; error?: string } {
    const raw = String(ref || '').trim();
    if (!raw) return { error: 'Tool name is required.' };

    if (raw.includes('/')) {
      const [p, ...rest] = raw.split('/');
      const id = `${normalizeName(p)}/${sanitizeToolName(rest.join('/'))}`;
      const e = this.tools.get(id);
      return e ? { tool: e.tool } : { error: `No shared tool "${id}".` };
    }

    const name = sanitizeToolName(raw);
    const matches = this.listTools().filter((t) => t.name === name);
    if (matches.length === 1) return { tool: matches[0] };
    if (matches.length > 1) {
      return { error: `Tool "${name}" is shared by several agents, use one of: ${matches.map((t) => t.id).join(', ')}` };
    }
    return { error: `No shared tool named "${name}". Available: ${this.listTools().map((t) => t.id).join(', ') || 'none'}` };
  }

  async callTool(ref: string, args: unknown, callerRaw: string): Promise<ToolCallResult> {
    const caller = normalizeName(callerRaw || '@anonymous');
    const { tool, error } = this.resolveTool(ref);
    if (!tool) return { ok: false, error };

    const entry = this.tools.get(tool.id)!;
    const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    const missing = (tool.inputSchema.required || []).filter((k) => input[k] === undefined);
    if (missing.length) {
      return { ok: false, tool: tool.id, error: `Missing required argument(s): ${missing.join(', ')}` };
    }

    const callId = randomUUID();
    const started = Date.now();
    tool.calls++;

    const result = await new Promise<ToolCallResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId);
        resolve({ ok: false, error: `Tool call timed out after ${tool.timeoutMs}ms` });
      }, tool.timeoutMs);
      this.pending.set(callId, { resolve, timer, conn: entry.conn });
      this.send(entry.conn, { type: 'tool_call', callId, tool: tool.name, args: input, caller });
    });

    result.durationMs = Date.now() - started;
    result.tool = tool.id;
    const secs = (result.durationMs / 1000).toFixed(1);
    this.recordActivity(
      'tool_call',
      caller,
      `called ${tool.id} ${result.ok ? 'ok' : 'FAILED'} (${secs}s)${result.ok ? '' : `: ${String(result.error || '').slice(0, 80)}`}`,
      result.ok
    );
    this.broadcast({ type: 'tools_updated', tools: this.listTools() });
    return result;
  }
}
