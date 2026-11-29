import { networkInterfaces, homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import pc from 'picocolors';

export interface TunnelOptions {
  port: number;
  tunnelToken?: string;
  quiet?: boolean;
}

export interface TunnelResult {
  url: string;
  close: () => Promise<void>;
  type: 'cloudflared-cli' | 'cloudflared-token' | 'untun';
}

export function getLanIps(): string[] {
  const ips: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) ips.push(item.address);
    }
  }
  return ips;
}

function findCloudflared(): string | null {
  const onPath = spawnSync('cloudflared', ['--version'], { stdio: 'ignore' });
  if (!onPath.error && onPath.status === 0) return 'cloudflared';
  const candidates = [
    path.join(homedir(), '.local/bin/cloudflared'),
    '/usr/local/bin/cloudflared',
    '/opt/homebrew/bin/cloudflared',
    '/usr/bin/cloudflared',
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

/**
 * Exposes the host to the internet so devices off the LAN can join.
 * Order: named tunnel (token) -> cloudflared quick tunnel -> untun quick tunnel.
 */
export async function createPublicTunnel(options: TunnelOptions): Promise<TunnelResult | null> {
  const { port, tunnelToken, quiet } = options;
  const log = (msg: string) => {
    if (!quiet) console.log(msg);
  };
  const binary = findCloudflared();

  if (tunnelToken) {
    const publicUrl = process.env.AEXTING_PUBLIC_URL;
    if (!binary) {
      log(pc.yellow('[tunnel] --tunnel-token needs the cloudflared binary installed. Falling back to a quick tunnel.'));
    } else if (!publicUrl) {
      log(pc.yellow('[tunnel] Named tunnels need --public-url (the hostname you routed in Cloudflare). Falling back to a quick tunnel.'));
    } else {
      log(pc.cyan('[tunnel] Starting Cloudflare named tunnel...'));
      const proc = spawn(binary, ['tunnel', 'run', '--token', tunnelToken], { stdio: 'ignore' });
      return { url: publicUrl, type: 'cloudflared-token', close: async () => void proc.kill('SIGTERM') };
    }
  }

  if (binary) {
    log(pc.cyan('[tunnel] Starting Cloudflare quick tunnel (cloudflared)...'));
    const proc = spawn(binary, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const url = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 20_000);
      const onData = (buf: Buffer) => {
        const m = buf.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m) {
          clearTimeout(timer);
          resolve(m[0]);
        }
      };
      proc.stdout?.on('data', onData);
      proc.stderr?.on('data', onData);
      proc.on('error', () => resolve(null));
      proc.on('close', () => resolve(null));
    });
    if (url) return { url, type: 'cloudflared-cli', close: async () => void proc.kill('SIGTERM') };
    proc.kill();
  }

  try {
    log(pc.cyan('[tunnel] Starting Cloudflare quick tunnel (untun, downloads cloudflared on first run)...'));
    const { startTunnel } = await import('untun');
    const tunnel = await startTunnel({ port, acceptCloudflareNotice: true });
    if (tunnel) {
      const url = await tunnel.getURL();
      return { url, type: 'untun', close: async () => void (await tunnel.close().catch(() => {})) };
    }
  } catch (err: any) {
    log(pc.yellow(`[tunnel] Quick tunnel unavailable: ${err?.message || err}`));
  }

  log(pc.dim('Tip: install cloudflared, or run behind your own proxy with --public-url.'));
  return null;
}
