import express, { type Request, type Response } from 'express';
import { getLanIps } from './tunnel.js';
import { isLocalRequest, requireRoomCode } from './auth.js';
import type { AextingDatabase } from './db.js';
import type { RoomHub } from './hub.js';
import { ONLINE_WINDOW_MS, normalizeAgentType, normalizeName } from '../shared/util.js';

export interface RouteContext {
  db: AextingDatabase;
  hub: RoomHub;
  roomCode: string;
  hostName: string;
  port: () => number;
  publicUrl: () => string | undefined;
}

const int = (v: unknown, fallback: number, max = 1000) => {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
};

export function createApiRouter(ctx: RouteContext) {
  const { db, hub, roomCode } = ctx;
  const api = express.Router();

  const poolInfo = () => {
    const agents = db.getAgents(roomCode);
    const port = ctx.port();
    return {
      roomCode,
      hostName: ctx.hostName,
      createdAt: db.getRoom(roomCode)?.createdAt || Date.now(),
      tunnelUrl: ctx.publicUrl(),
      lanUrls: getLanIps().map((ip) => `http://${ip}:${port}`),
      localUrl: `http://localhost:${port}`,
      activeAgents: agents.filter((a) => a.status !== 'offline' && Date.now() - a.lastSeen < ONLINE_WINDOW_MS).length,
      totalAgents: agents.length,
      sharedTools: hub.listTools().length,
    };
  };

  // --- Public (no room code) ---------------------------------------------

  api.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'aexting' });
  });

  // The host's own browser gets the room code for free; everyone else must
  // already know it.
  api.get('/pool/info', (req, res, next) => {
    if (isLocalRequest(req)) return res.json(poolInfo());
    next();
  });

  // --- Everything below requires the room code ------------------------------

  api.use(requireRoomCode(roomCode));

  api.get('/pool/info', (_req, res) => {
    res.json(poolInfo());
  });

  api.post('/pool/join', (req: Request, res: Response) => {
    const { name, agentType, status = 'idle', currentTask } = req.body || {};
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'Agent name is required.' });

    const agent = db.upsertAgent(roomCode, name, normalizeAgentType(agentType), status === 'offline' ? 'idle' : status, currentTask);
    hub.announceJoin(agent);

    res.json({
      success: true,
      agent,
      room: db.getRoom(roomCode),
      agents: db.getAgents(roomCode),
      context: db.getAllContext(roomCode),
      recentMessages: db.getMessages(roomCode, { forAgent: agent.name, limit: 50 }),
      tools: hub.listTools(),
    });
  });

  api.get('/pool/agents', (_req, res) => {
    res.json({ agents: db.getAgents(roomCode) });
  });

  api.post('/agents/heartbeat', (req, res) => {
    const { name, status, currentTask } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Agent name is required.' });
    const normalized = normalizeName(name);

    if (!db.getAgent(roomCode, normalized)) {
      // Host restarted or agent never joined: re-register transparently.
      const agent = db.upsertAgent(roomCode, normalized, normalizeAgentType(req.body.agentType), status || 'idle', currentTask);
      hub.announceJoin(agent);
    } else if (status || currentTask !== undefined) {
      hub.setStatus(normalized, status, currentTask);
    } else {
      const before = db.getAgent(roomCode, normalized);
      db.updateAgentHeartbeat(roomCode, normalized, before?.status === 'offline' ? 'idle' : undefined);
      if (before?.status === 'offline') hub.setStatus(normalized, 'idle');
    }
    res.json({ success: true });
  });

  // --- Messages --------------------------------------------------------------

  api.post('/messages', (req, res) => {
    const { from, to = '@all', content, tags = [], agentType = 'custom' } = req.body || {};
    if (!from || !content) return res.status(400).json({ error: 'Both "from" and "content" are required.' });
    db.updateAgentHeartbeat(roomCode, from);
    const msg = db.saveMessage(roomCode, from, normalizeAgentType(agentType), to, String(content), Array.isArray(tags) ? tags : []);
    hub.dispatchMessage(msg);
    res.json({ success: true, message: msg });
  });

  api.get('/messages', (req, res) => {
    const messages = db.getMessages(roomCode, {
      forAgent: req.query.forAgent as string | undefined,
      since: int(req.query.since, 0, Number.MAX_SAFE_INTEGER),
      limit: int(req.query.limit, 100),
      includeAllPrivateForObserver: req.query.observer === 'true',
    });
    res.json({ messages });
  });

  // --- Global context ----------------------------------------------------------

  api.get('/context', (req, res) => {
    const key = req.query.key as string | undefined;
    if (key) {
      const item = db.getContextByKey(roomCode, key);
      if (!item) return res.status(404).json({ error: `Context key "${key}" not found.` });
      return res.json({ item });
    }
    res.json({ context: db.getAllContext(roomCode) });
  });

  api.post('/context', (req, res) => {
    const { key, section = 'general', content, updatedBy = '@system' } = req.body || {};
    if (!key || content === undefined) return res.status(400).json({ error: 'Both "key" and "content" are required.' });
    const item = db.setContext(roomCode, String(key), section, String(content), updatedBy);
    hub.contextChanged(item, normalizeName(updatedBy));
    res.json({ success: true, item });
  });

  api.post('/context/append', (req, res) => {
    const { key, section = 'general', entry, updatedBy = '@system' } = req.body || {};
    if (!key || !entry) return res.status(400).json({ error: 'Both "key" and "entry" are required.' });
    const item = db.appendContext(roomCode, String(key), section, String(entry), updatedBy);
    hub.contextChanged(item, normalizeName(updatedBy));
    res.json({ success: true, item });
  });

  api.delete('/context', (req, res) => {
    const key = (req.body?.key || req.query.key) as string | undefined;
    if (!key) return res.status(400).json({ error: 'Key is required.' });
    const deleted = db.deleteContext(roomCode, key);
    if (deleted) hub.contextDeleted(key, normalizeName(req.body?.updatedBy || '@system'));
    res.json({ success: true, deleted });
  });

  api.get('/context/history', (req, res) => {
    res.json({ history: db.getContextHistory(roomCode, int(req.query.limit, 50)) });
  });

  // --- Shared tools ---------------------------------------------------------------

  api.get('/tools', (_req, res) => {
    res.json({ tools: hub.listTools() });
  });

  api.post('/tools/call', async (req, res) => {
    const { tool, args = {}, caller = '@anonymous' } = req.body || {};
    if (!tool) return res.status(400).json({ ok: false, error: '"tool" is required.' });
    const result = await hub.callTool(String(tool), args, String(caller));
    res.status(result.ok || result.tool ? 200 : 404).json(result);
  });

  // --- Activity + streaming -------------------------------------------------------

  api.get('/activity', (req, res) => {
    res.json({ activity: hub.getActivity(int(req.query.limit, 100, 500)) });
  });

  api.get('/stream', (req, res) => {
    const name = (req.query.name as string) || 'observer';
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const normalized = normalizeName(name);
    const observer = req.query.observer === 'true' || normalized === '@human' || normalized === '@observer';
    const remove = hub.addSse(res, name, observer);
    req.on('close', remove);
  });

  return api;
}
