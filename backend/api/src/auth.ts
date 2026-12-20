import { Router } from 'express';
import { randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { rateLimit } from 'express-rate-limit';
import { supabase } from './supabase';
import { asyncHandler, hashToken, SESSION_COOKIE } from './middleware';

const router = Router();

export default router;

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax' as const,
  path: '/',
  maxAge: SESSION_TTL_SECONDS * 1000,
};

const clearCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax' as const,
  path: '/',
};

const loginSchema = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1),
});

/**
 * Login rate limit: 5 attempts per 15 min per IP, standard headers.
 * Applied to the login route ONLY.
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again later.' },
});

/**
 * Escape LIKE/ILIKE wildcards so a value containing % or _ is matched
 * literally, then use ilike for a case-insensitive exact match
 * (the equivalent of SQL lower(email) = lower($1)).
 */
function escapeIlike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

router.post(
  '/login',
  loginLimiter,
  asyncHandler(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    const { email, password } = parsed.data;

    const { data: users, error: lookupError } = await supabase
      .from('hr_users')
      .select('id, email, name, password_hash')
      .ilike('email', escapeIlike(email.trim()))
      .limit(1);

    if (lookupError) {
      console.error('login lookup failed:', lookupError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    const user = users?.[0] as
      | { id: string; email: string; name: string; password_hash: string }
      | undefined;

    // Generic failure: never reveal whether the email or password was wrong.
    const passwordOk =
      user !== undefined && (await bcrypt.compare(password, user.password_hash));
    if (!user || !passwordOk) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

    const { error: insertError } = await supabase.from('sessions').insert({
      user_id: user.id,
      token_hash: hashToken(token),
      expires_at: expiresAt.toISOString(),
    });

    if (insertError) {
      console.error('session insert failed:', insertError.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    res.cookie(SESSION_COOKIE, token, cookieOptions);
    res.status(200).json({ id: user.id, name: user.name, email: user.email });
  })
);

/**
 * Logout: delete the session row by token_hash (works even if the cookie's
 * Max-Age has passed but the DB row hasn't expired yet) and clear the cookie.
 * Always answers 200 so the client can always reset its state — which is why
 * this route is exempt from requireAuth in middleware.ts.
 */
router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token === 'string' && token.length > 0) {
      await supabase.from('sessions').delete().eq('token_hash', hashToken(token));
    }
    res.clearCookie(SESSION_COOKIE, clearCookieOptions);
    res.status(200).json({ ok: true });
  })
);

router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== 'string' || token.length === 0) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { data, error } = await supabase
      .from('sessions')
      .select('hr_users(id, name, email)')
      .eq('token_hash', hashToken(token))
      .gt('expires_at', new Date().toISOString())
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error('me query failed:', error.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    const user = data?.hr_users as
      | { id: string; name: string; email: string }
      | null
      | undefined;

    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    res.status(200).json({ id: user.id, name: user.name, email: user.email });
  })
);
