import type {
  ActivityEvent,
  Agent,
  AgentStatus,
  ContextHistory,
  ContextItem,
  Message,
  SharedTool,
  ToolCallResult,
} from '../shared/types.js';
import type { Connection } from './config.js';

export class AextingApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Thin typed wrapper over the host's REST API. Used by the CLI, TUI and MCP bridge. */
export class AextingApi {
  constructor(public readonly conn: Connection) {}

  async request<T>(endpoint: string, method = 'GET', body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.conn.url}/api${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Aexting-Room': this.conn.code },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err: any) {
      throw new AextingApiError(0, `Cannot reach Aexting host at ${this.conn.url} (${err?.cause?.code || err?.message})`);
    }
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!res.ok && !(endpoint === '/tools/call' && data && 'ok' in data)) {
      throw new AextingApiError(res.status, data?.error || `HTTP ${res.status}`);
    }
    return data as T;
  }

  private q(params: Record<string, string | number | boolean | undefined>) {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) s.set(k, String(v));
    const str = s.toString();
    return str ? `?${str}` : '';
  }

  info() {
    return this.request<{
      roomCode: string;
      hostName: string;
      tunnelUrl?: string;
      lanUrls: string[];
      localUrl: string;
      activeAgents: number;
      totalAgents: number;
      sharedTools: number;
    }>('/pool/info');
  }

  join(status: AgentStatus = 'idle', currentTask?: string) {
    return this.request<{ agent: Agent; agents: Agent[]; tools: SharedTool[] }>('/pool/join', 'POST', {
      name: this.conn.name,
      agentType: this.conn.type,
      status,
      currentTask,
    });
  }

  heartbeat(status?: AgentStatus, currentTask?: string) {
    return this.request('/agents/heartbeat', 'POST', {
      name: this.conn.name,
      agentType: this.conn.type,
      status,
      currentTask,
    });
  }

  async agents() {
    return (await this.request<{ agents: Agent[] }>('/pool/agents')).agents;
  }

  async send(to: string, content: string, tags: string[] = []) {
    return (
      await this.request<{ message: Message }>('/messages', 'POST', {
        from: this.conn.name,
        agentType: this.conn.type,
        to,
        content,
        tags,
      })
    ).message;
  }

  async messages(opts: { since?: number; limit?: number; observer?: boolean } = {}) {
    return (
      await this.request<{ messages: Message[] }>(
        `/messages${this.q({ forAgent: opts.observer ? undefined : this.conn.name, observer: opts.observer || undefined, since: opts.since, limit: opts.limit })}`
      )
    ).messages;
  }

  async context(): Promise<ContextItem[]> {
    return (await this.request<{ context: ContextItem[] }>('/context')).context;
  }

  async contextItem(key: string): Promise<ContextItem> {
    return (await this.request<{ item: ContextItem }>(`/context${this.q({ key })}`)).item;
  }

  async setContext(key: string, content: string, section = 'general') {
    return (await this.request<{ item: ContextItem }>('/context', 'POST', { key, content, section, updatedBy: this.conn.name })).item;
  }

  async appendContext(key: string, entry: string, section = 'general') {
    return (
      await this.request<{ item: ContextItem }>('/context/append', 'POST', { key, entry, section, updatedBy: this.conn.name })
    ).item;
  }

  deleteContext(key: string) {
    return this.request<{ deleted: boolean }>('/context', 'DELETE', { key, updatedBy: this.conn.name });
  }

  async history(limit = 50) {
    return (await this.request<{ history: ContextHistory[] }>(`/context/history${this.q({ limit })}`)).history;
  }

  async tools() {
    return (await this.request<{ tools: SharedTool[] }>('/tools')).tools;
  }

  callTool(tool: string, args: Record<string, unknown> = {}) {
    return this.request<ToolCallResult>('/tools/call', 'POST', { tool, args, caller: this.conn.name });
  }

  async activity(limit = 100) {
    return (await this.request<{ activity: ActivityEvent[] }>(`/activity${this.q({ limit })}`)).activity;
  }
}
