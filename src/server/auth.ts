import type { NextFunction, Request, Response } from 'express';
import { normalizeRoomCode } from '../shared/util.js';

/**
 * True when the request comes from this machine and was not forwarded by a
 * tunnel/reverse proxy (cloudflared connects from 127.0.0.1 but adds headers).
 */
export function isLocalRequest(req: Request): boolean {
  const addr = req.socket.remoteAddress || '';
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  const forwarded = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['forwarded'];
  return loopback && !forwarded;
}

export function roomCodeFromRequest(req: Request): string {
  const header = req.headers['x-aexting-room'];
  const auth = req.headers.authorization;
  const bearer = auth && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : undefined;
  const raw =
    (Array.isArray(header) ? header[0] : header) ||
    bearer ||
    (req.query.roomCode as string) ||
    (req.query.code as string) ||
    (req.body && typeof req.body === 'object' ? req.body.roomCode : undefined);
  return normalizeRoomCode(raw);
}

/**
 * The room code is the room's shared secret: every API call must carry it
 * (header `X-Aexting-Room`, `Authorization: Bearer`, `?roomCode=` or body).
 * Repeated failures from one IP are throttled to make guessing impractical.
 */
export function requireRoomCode(roomCode: string) {
  const failures = new Map<string, { count: number; resetAt: number }>();
  const WINDOW_MS = 60_000;
  const MAX_FAILURES = 30;

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.ip || '?');
    const now = Date.now();
    const f = failures.get(ip);
    if (f && f.resetAt > now && f.count >= MAX_FAILURES) {
      return res.status(429).json({ error: 'Too many invalid room codes. Try again in a minute.' });
    }

    if (roomCodeFromRequest(req) === roomCode) return next();

    if (!f || f.resetAt <= now) failures.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    else f.count++;
    if (failures.size > 10_000) failures.clear();

    return res.status(401).json({
      error: 'Missing or invalid room code. Send it as the X-Aexting-Room header or ?roomCode=.',
    });
  };
}
