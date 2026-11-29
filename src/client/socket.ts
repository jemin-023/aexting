import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { AgentStatus, ToolCallResult, ToolSpec, WSClientMessage, WSServerMessage } from '../shared/types.js';
import type { Connection } from './config.js';
import { deviceName } from './config.js';

export type ToolHandler = (
  tool: string,
  args: Record<string, unknown>,
  caller: string
) => Promise<ToolCallResult> | ToolCallResult;

export interface SocketOptions {
  status?: AgentStatus;
  currentTask?: string;
  /** Reconnect automatically when the host drops (default true). */
  reconnect?: boolean;
}

/**
 * Persistent WebSocket session with a room. Reconnects with backoff and
 * re-announces shared tools after every reconnect, so a host restart or a
 * flaky hackathon Wi-Fi doesn't silently drop your tools.
 *
 * Events: 'open', 'close', 'welcome', 'event' (every server payload), plus one
 * event per server message type ('message', 'agent_status', ...).
 */
export class AextingSocket extends EventEmitter {
  private ws?: WebSocket;
  private sharedTools: ToolSpec[] = [];
  private toolHandler?: ToolHandler;
  private retry = 0;
  private closed = false;
  private retryTimer?: NodeJS.Timeout;
  public connected = false;

  constructor(public readonly conn: Connection, private opts: SocketOptions = {}) {
    super();
  }

  connect() {
    this.closed = false;
    const wsUrl = this.conn.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.on('open', () => {
      this.retry = 0;
      this.connected = true;
      this.send({
        type: 'join',
        roomCode: this.conn.code,
        name: this.conn.name,
        agentType: this.conn.type,
        status: this.opts.status || 'idle',
        currentTask: this.opts.currentTask,
        device: deviceName(),
      });
      this.emit('open');
    });

    ws.on('message', (raw) => {
      let msg: WSServerMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'welcome' && this.sharedTools.length) {
        this.send({ type: 'share_tools', tools: this.sharedTools });
      }
      if (msg.type === 'tool_call') void this.handleToolCall(msg.callId, msg.tool, msg.args, msg.caller);
      this.emit('event', msg);
      this.emit(msg.type, msg);
    });

    ws.on('close', (code) => {
      const wasConnected = this.connected;
      this.connected = false;
      if (wasConnected) this.emit('close', code);
      if (code === 4001) {
        this.closed = true;
        this.emit('fatal', new Error('Invalid room code'));
        return;
      }
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      this.emit('connect_error', err);
    });
    return this;
  }

  private scheduleReconnect() {
    if (this.closed || this.opts.reconnect === false) return;
    const delay = Math.min(1000 * 2 ** this.retry, 15_000);
    this.retry++;
    this.emit('reconnecting', delay);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  send(payload: WSClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  message(to: string, content: string, tags?: string[]) {
    return this.send({ type: 'message', to, content, tags });
  }

  status(status: AgentStatus, currentTask?: string) {
    this.opts.status = status;
    this.opts.currentTask = currentTask;
    return this.send({ type: 'status', status, currentTask });
  }

  /** Share tools with the room; `handler` runs on this device when called. */
  shareTools(tools: ToolSpec[], handler: ToolHandler) {
    const byName = new Map(this.sharedTools.map((t) => [t.name, t]));
    for (const t of tools) byName.set(t.name, t);
    this.sharedTools = [...byName.values()];
    this.toolHandler = handler;
    this.send({ type: 'share_tools', tools });
  }

  private async handleToolCall(callId: string, tool: string, args: Record<string, unknown>, caller: string) {
    let result: ToolCallResult;
    try {
      result = this.toolHandler
        ? await this.toolHandler(tool, args || {}, caller)
        : { ok: false, error: 'This agent does not provide tools' };
    } catch (err: any) {
      result = { ok: false, error: err?.message || String(err) };
    }
    this.send({ type: 'tool_result', callId, result });
  }

  close() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close();
  }
}
