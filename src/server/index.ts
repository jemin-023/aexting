import express from 'express';
import cors from 'cors';
import { createServer, type Server } from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { AextingDatabase } from './db.js';
import { RoomHub } from './hub.js';
import { createApiRouter } from './routes.js';
import { createPublicTunnel, getLanIps } from './tunnel.js';
import { DEFAULT_PORT, generateRoomCode, normalizeRoomCode } from '../shared/util.js';
import { aextingHome } from '../client/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

export interface ServerOptions {
  port?: number;
  host?: string;
  roomCode?: string;
  hostName?: string;
  enableTunnel?: boolean;
  tunnelToken?: string;
  publicUrl?: string;
  /** SQLite file path, or ':memory:'. Defaults to ~/.aexting/aexting.db */
  dbPath?: string;
  /** Log tunnel progress to stdout (off for the TUI). */
  quiet?: boolean;
}

export interface StartInfo {
  localUrl: string;
  lanUrls: string[];
  tunnelUrl?: string;
}

export class AextingServer {
  public readonly app: express.Express;
  public readonly server: Server;
  public readonly wss: WebSocketServer;
  public readonly db: AextingDatabase;
  public readonly hub: RoomHub;
  public readonly roomCode: string;
  public readonly hostName: string;
  public port: number;
  public host: string;
  public publicUrl?: string;

  private enableTunnel: boolean;
  private tunnelToken?: string;
  private tunnelClose?: () => Promise<void>;
  private quiet: boolean;

  constructor(options: ServerOptions = {}) {
    this.port = options.port ?? parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
    this.host = options.host || '0.0.0.0';
    this.roomCode = normalizeRoomCode(options.roomCode || process.env.AEXTING_ROOM || generateRoomCode());
    this.hostName = options.hostName || 'Aexting-Host';
    this.enableTunnel = options.enableTunnel ?? false;
    this.tunnelToken = options.tunnelToken || process.env.CLOUDFLARE_TUNNEL_TOKEN;
    this.publicUrl = options.publicUrl || process.env.AEXTING_PUBLIC_URL;
    this.quiet = options.quiet ?? false;

    const dbPath = options.dbPath || process.env.AEXTING_DB || path.join(aextingHome(), 'aexting.db');
    if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new AextingDatabase(dbPath);
    this.hub = new RoomHub(this.db, this.roomCode, this.hostName);

    this.app = express();
    this.app.disable('x-powered-by');
    this.app.use(cors());
    this.app.use(express.json({ limit: '2mb' }));
    this.app.use(
      '/api',
      createApiRouter({
        db: this.db,
        hub: this.hub,
        roomCode: this.roomCode,
        hostName: this.hostName,
        port: () => this.port,
        publicUrl: () => this.publicUrl,
      })
    );
    this.app.use(express.static(PUBLIC_DIR));
    this.app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
      res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    });

    this.server = createServer(this.app);
    this.wss = new WebSocketServer({ server: this.server, path: '/ws', maxPayload: 4 * 1024 * 1024 });
    this.wss.on('connection', (ws) => this.hub.addSocket(ws));
  }

  async start(): Promise<StartInfo> {
    this.db.createRoom(this.roomCode, this.hostName, this.publicUrl);
    this.db.markAllOffline(this.roomCode);
    if (!this.db.getContextByKey(this.roomCode, 'welcome')) {
      this.db.setContext(
        this.roomCode,
        'welcome',
        'overview',
        [
          `Room ${this.roomCode} on ${this.hostName}.`,
          'This blackboard is shared by every agent in the room.',
          'Suggested keys: "plan" (who does what), "decisions", "api_contract", "blockers".',
        ].join('\n'),
        '@system'
      );
    }

    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        if (addr && typeof addr === 'object') this.port = addr.port;
        resolve();
      });
    });
    this.hub.start();

    if ((this.enableTunnel || this.tunnelToken) && !this.publicUrl) {
      const tunnel = await createPublicTunnel({ port: this.port, tunnelToken: this.tunnelToken, quiet: this.quiet });
      if (tunnel) {
        this.publicUrl = tunnel.url;
        this.tunnelClose = tunnel.close;
        this.db.updateRoomTunnel(this.roomCode, tunnel.url);
      }
    }

    return {
      localUrl: `http://localhost:${this.port}`,
      lanUrls: getLanIps().map((ip) => `http://${ip}:${this.port}`),
      tunnelUrl: this.publicUrl,
    };
  }

  async stop() {
    this.hub.stop();
    if (this.tunnelClose) await this.tunnelClose();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.db.close();
  }
}
