import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createHash } from 'crypto';
import { supabase } from './supabase';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; name: string; email: string };
    }
  }
}

export const SESSION_COOKIE = 'session';

/** sha256 hex of a raw session token — the value stored in sessions.token_hash. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Wrap async route handlers so rejections reach the Express error handler
 * (which always responds with the JSON { error } envelope, never a stack).
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * requireAuth: reads the session cookie, hashes it, and looks up a live
 * session joined to its HR user. On success attaches req.user; else 401.
 */
export const requireAuth: RequestHandler = asyncHandler(
  async (req, res, next) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token || typeof token !== 'string') {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { data, error } = await supabase
      .from('sessions')
      .select('expires_at, hr_users(id, name, email)')
      .eq('token_hash', hashToken(token))
      .gt('expires_at', new Date().toISOString())
      .limit(1)
      .maybeSingle();

    if (error) {
      // Supabase internals are never leaked to the client.
      console.error('requireAuth query failed:', error.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    const embedded = data?.hr_users as
      | { id: string; name: string; email: string }
      | null
      | undefined;

    if (!data || !embedded) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    req.user = { id: embedded.id, name: embedded.name, email: embedded.email };
    next();
  }
);

/**
 * Mount requireAuth on every /api/* route except the ones that must be
 * reachable without a session:
 *   - POST /api/auth/login (obviously)
 *   - GET  /api/auth/logout (must always answer 200 so a stale cookie can be cleared)
 *   - GET  /api/health
 */
export function mountProtectedApi(app: {
  use: (handler: RequestHandler) => unknown;
}): void {
  const openPaths = new Set(['/api/auth/login', '/api/auth/logout', '/api/health']);

  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (req.method === 'OPTIONS') return next();
    if (openPaths.has(req.path)) return next();
    return requireAuth(req, res, next);
  });
}
