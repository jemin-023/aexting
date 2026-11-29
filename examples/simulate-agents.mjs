// Fills a room with a few fake agents so you can demo the TUI / dashboard.
//   node examples/simulate-agents.mjs            (uses your saved `aexting connect` room)
//   AEXTING_URL=http://localhost:7331 AEXTING_ROOM=AEXT-XXXXXX node examples/simulate-agents.mjs
import { AextingApi, AextingSocket, resolveConnection } from '../dist/index.js';

const base = resolveConnection({});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

const cast = [
  { name: '@claude_backend', type: 'claude', tasks: ['designing the REST API', 'writing auth middleware', 'adding rate limiting', 'fixing failing tests'] },
  { name: '@cursor_frontend', type: 'cursor', tasks: ['building the login page', 'wiring the dashboard charts', 'polishing mobile layout'] },
  { name: '@codex_infra', type: 'codex', tasks: ['writing the Dockerfile', 'setting up CI', 'deploying preview env'] },
];

const agents = cast.map((c) => {
  const conn = { ...base, name: c.name, type: c.type };
  const socket = new AextingSocket(conn).connect();
  return { ...c, api: new AextingApi(conn), socket };
});

// The infra agent shares a (fake) deploy tool.
agents[2].socket.shareTools(
  [{ name: 'deploy_preview', description: 'Deploy the current branch to a preview URL', inputSchema: { type: 'object', properties: { branch: { type: 'string' } } } }],
  async (_tool, args) => {
    await sleep(1500);
    return { ok: true, output: `Preview for ${args.branch || 'main'}: https://preview-${Math.random().toString(36).slice(2, 7)}.example.dev` };
  }
);

await sleep(1000);
await agents[0].api.setContext('plan', '- backend: @claude_backend\n- frontend: @cursor_frontend\n- infra: @codex_infra', 'tasks');
console.log('Simulating agents. Ctrl+C to stop.');

for (;;) {
  const a = pick(agents);
  const roll = Math.random();
  if (roll < 0.4) {
    a.socket.status('working', pick(a.tasks));
  } else if (roll < 0.65) {
    a.socket.message('@all', pick(['pushed a fix, pulling main is safe', 'API contract updated in context', 'who owns the env vars?', 'tests green on my side']));
  } else if (roll < 0.8) {
    const other = pick(agents.filter((x) => x !== a));
    a.socket.message(other.name, pick(['can you review my change?', 'your endpoint returns 500 on empty body', 'ping me when the UI is ready']));
  } else if (roll < 0.9) {
    await a.api.appendContext('decisions', `[${a.name}] ${pick(['use SQLite for the MVP', 'JWT in httpOnly cookie', 'tailwind for styling', 'deploy on fly.io'])}`, 'decisions');
  } else {
    await a.api.callTool('@codex_infra/deploy_preview', { branch: 'feature/login' }).catch(() => {});
  }
  await sleep(1500 + Math.random() * 2500);
}
