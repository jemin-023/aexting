import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

// Keep tests from touching the real ~/.aexting.
process.env.AEXTING_HOME = mkdtempSync(path.join(tmpdir(), 'aexting-test-'));

const { AextingServer } = await import('../dist/index.js');

export const CODE = 'TEST-ROOM42';

export async function startHost(extra = {}) {
  const server = new AextingServer({ port: 0, host: '127.0.0.1', roomCode: CODE, dbPath: ':memory:', quiet: true, ...extra });
  const info = await server.start();
  const url = info.localUrl;
  return {
    server,
    url,
    conn: (name, type = 'custom') => ({ url, code: CODE, name, type }),
    api: (endpoint, { method = 'GET', body, code = CODE, headers = {} } = {}) =>
      fetch(`${url}/api${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(code ? { 'X-Aexting-Room': code } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    stop: () => server.stop(),
  };
}

/** Raw WebSocket agent that records everything it receives. */
export function wsAgent(url, name, agentType = 'custom', code = CODE) {
  const ws = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
  const received = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    received.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const agent = {
    ws,
    name,
    received,
    send: (payload) => ws.send(JSON.stringify(payload)),
    waitFor(pred, timeout = 3000) {
      const hit = received.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${name}: timed out waiting`)), timeout);
        waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
      });
    },
    messages: () => received.filter((m) => m.type === 'message').map((m) => m.message),
    close: () => ws.close(),
  };
  agent.ready = new Promise((resolve, reject) => {
    ws.on('open', () => agent.send({ type: 'join', roomCode: code, name, agentType }));
    ws.on('error', reject);
    agent.waitFor((m) => m.type === 'welcome' || m.type === 'error').then(resolve, reject);
  });
  return agent;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
