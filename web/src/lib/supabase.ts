import type { SupabaseClient } from '@supabase/supabase-js';
import { api, type SupabaseConfig } from './api';

/**
 * Supabase sign-in (Google, or a 6-digit code by email). Supabase only proves who the person is: once it has a
 * session, the app trades the access token for its own session cookie and drops the Supabase session.
 * The client is loaded on demand, so signed-in users never download it.
 */

let client: Promise<SupabaseClient> | null = null;
function supabase(cfg: SupabaseConfig): Promise<SupabaseClient> {
  client ??= import('@supabase/supabase-js').then(({ createClient }) =>
    createClient(cfg.url, cfg.anonKey, { auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } }));
  return client;
}

async function finish(sb: SupabaseClient, accessToken: string) {
  try {
    await api.supabaseSignIn(accessToken);
  } finally {
    await sb.auth.signOut({ scope: 'local' }).catch(() => {});
  }
}

/** Send the browser to Google. It comes back to this page with ?code=… (see completeRedirect). */
export async function signInWithGoogle(cfg: SupabaseConfig) {
  const sb = await supabase(cfg);
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: `${location.origin}/` } });
  if (error) throw error;
}

/** Email a sign-in code (and a link, if the project's email template still has one). */
export async function sendEmailCode(cfg: SupabaseConfig, email: string) {
  const sb = await supabase(cfg);
  const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: `${location.origin}/` } });
  if (error) throw error;
}

export async function verifyEmailCode(cfg: SupabaseConfig, email: string, code: string) {
  const sb = await supabase(cfg);
  const { data, error } = await sb.auth.verifyOtp({ email, token: code, type: 'email' });
  if (error) throw error;
  if (!data.session) throw new Error('That code didn’t sign you in. Ask for a new one.');
  await finish(sb, data.session.access_token);
}

/** After Google (or an email link) sends the browser back: finish signing in. Returns false when this isn't a return. */
export async function completeRedirect(cfg: SupabaseConfig): Promise<boolean> {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const failed = params.get('error_description');
  if (!code && !failed) return false;
  history.replaceState(null, '', location.pathname);
  if (failed) throw new Error(failed);
  const sb = await supabase(cfg);
  const { data, error } = await sb.auth.exchangeCodeForSession(code!);
  if (error) throw error;
  await finish(sb, data.session.access_token);
  return true;
}
