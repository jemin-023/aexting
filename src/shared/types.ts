// ---------------------------------------------------------------------------
// Shared data model + wire protocol used by the host, the clients (CLI, TUI,
// MCP bridge) and the web dashboard.
// ---------------------------------------------------------------------------

export type AgentType =
  | 'claude'
  | 'antigravity'
  | 'opencode'
  | 'cursor'
  | 'codex'
  | 'aider'
  | 'custom'
  | 'human';

export type AgentStatus = 'idle' | 'working' | 'waiting' | 'offline';

export interface Room {
  code: string;
  hostName: string;
  createdAt: number;
  tunnelUrl?: string;
}

export interface Agent {
  name: string; // always normalized: '@claude'
  roomCode: string;
  agentType: AgentType;
  status: AgentStatus;
  currentTask?: string;
  joinedAt: number;
  lastSeen: number;
}

export interface Message {
  id: string;
  roomCode: string;
  senderName: string;
  senderType: AgentType;
  recipientName: string; // '@all' for broadcast, '@agent' for a private whisper
  content: string;
  tags: string[];
  isPrivate: boolean;
  timestamp: number;
}

export interface ContextItem {
  key: string;
  roomCode: string;
  section: string;
  content: string;
  updatedBy: string;
  updatedAt: number;
  version: number;
}

export interface ContextHistory {
  id: string;
  roomCode: string;
  key: string;
  section: string;
  oldContent: string;
  newContent: string;
  updatedBy: string;
  timestamp: number;
}

// --- Shared tools ----------------------------------------------------------

/** JSON-Schema object describing a tool's arguments. */
export interface ToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  [k: string]: unknown;
}

/** What a provider announces when it shares a tool with the room. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema?: ToolInputSchema;
  /** Max time a call may take before the host gives up (ms). */
  timeoutMs?: number;
}

/** A tool as the room sees it: tied to the agent/device that provides it. */
export interface SharedTool extends ToolSpec {
  /** Fully-qualified id callers can always use: '@provider/name'. */
  id: string;
  provider: string;
  providerType: AgentType;
  device?: string;
  inputSchema: ToolInputSchema;
  registeredAt: number;
  calls: number;
}

export interface ToolCallResult {
  ok: boolean;
  /** Text output (stdout, MCP text content, etc). */
  output?: string;
  /** Optional structured payload. */
  data?: unknown;
  error?: string;
  durationMs?: number;
  tool?: string;
}

// --- Activity feed ---------------------------------------------------------

export type ActivityKind =
  | 'join'
  | 'leave'
  | 'status'
  | 'context'
  | 'tool_shared'
  | 'tool_unshared'
  | 'tool_call';

export interface ActivityEvent {
  id: string;
  kind: ActivityKind;
  actor: string;
  summary: string;
  timestamp: number;
  ok?: boolean;
}

// --- WebSocket protocol ----------------------------------------------------

export type WSClientMessage =
  | {
      type: 'join';
      roomCode: string;
      name: string;
      agentType: AgentType;
      status?: AgentStatus;
      currentTask?: string;
      device?: string;
    }
  | { type: 'message'; to: string; content: string; tags?: string[]; roomCode?: string }
  | { type: 'status'; status: AgentStatus; currentTask?: string; roomCode?: string }
  | { type: 'context_set'; key: string; section?: string; content: string; roomCode?: string }
  | { type: 'context_append'; key: string; section?: string; entry: string; roomCode?: string }
  | { type: 'share_tools'; tools: ToolSpec[] }
  | { type: 'unshare_tools'; names: string[] }
  | { type: 'tool_result'; callId: string; result: ToolCallResult }
  | { type: 'ping' };

export type WSServerMessage =
  | {
      type: 'welcome';
      agent: Agent;
      room: Room;
      agents: Agent[];
      context: ContextItem[];
      recentMessages: Message[];
      tools: SharedTool[];
      activity: ActivityEvent[];
    }
  | { type: 'message'; message: Message }
  | { type: 'agent_joined'; agent: Agent }
  | { type: 'agent_left'; name: string }
  | { type: 'agent_status'; name: string; status: AgentStatus; currentTask?: string }
  | { type: 'context_updated'; item: ContextItem; updatedBy: string }
  | { type: 'context_deleted'; key: string }
  | { type: 'tools_updated'; tools: SharedTool[] }
  | { type: 'tool_call'; callId: string; tool: string; args: Record<string, unknown>; caller: string }
  | { type: 'activity'; event: ActivityEvent }
  | { type: 'error'; error: string }
  | { type: 'pong' };
