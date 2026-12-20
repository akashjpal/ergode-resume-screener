import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_SECRET_KEY, SUPABASE_URL } from './env';

/**
 * Singleton Supabase client using the service/secret key.
 *
 * RLS denies everything to non-service roles, so ALL data access in this app
 * goes through this client. Auth persistence is disabled: we implement our
 * own session table + cookie auth and never use Supabase Auth.
 */
export const supabase: SupabaseClient = createClient(
  SUPABASE_URL,
  SUPABASE_SECRET_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  }
);
