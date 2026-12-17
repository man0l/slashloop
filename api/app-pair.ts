// /api/app/* — sign-in handoff for the Slashloop iOS app (SLA-1953).
//
//   GET  /api/app/config        → { supabaseUrl, supabaseAnonKey } (public; the
//                                 app signs in with email+password and refreshes
//                                 its session against Supabase directly)
//   POST /api/app/pair          → { code, link, expiresAt } — Bearer Supabase token.
//                                 body { challenge? }: base64url SHA-256 of a
//                                 verifier only the app holds (the in-app Google
//                                 handoff); absent for a QR shown on a computer.
//   POST /api/app/pair/redeem   → a Supabase session for the code's user.
//                                 body { code, verifier? }
//
// The code is stateless: base64url(payload).hex(HMAC) under a domain-separated
// message ("slashloop:app-pair"), so it can never be replayed as a media or
// gallery signature. It lives PAIR_TTL_SECONDS. Where the SHARD_DIRECTORY KV is
// bound, redeeming burns the code's nonce so a photographed QR can't be used a
// second time; KV is eventually consistent, so that is best-effort on top of
// the short TTL, not the only guard.
//
// Redeeming mints the session the same way a magic link would: the admin API
// generates a one-time token hash for the user's email (no email is sent) and
// /auth/v1/verify trades it for a normal Supabase session, so the app ends up
// with the same access + refresh tokens as a web sign-in.
//
// The challenge closes the custom-scheme hole: /app/pair?mode=app redirects to
// slashloop://pair?code=…, and any app could claim that scheme. A code minted
// with a challenge only redeems with the verifier, which never leaves the app
// that started the handoff (PKCE, RFC 7636 S256).

import { verifySupabaseJwt } from '../remote/auth.js';
import { corsHeaders, corsPreflight } from '../src/lib/cors.js';
import { getShardDirectory } from '../src/cf/kv.js';

export const PAIR_TTL_SECONDS = 120;
const DOMAIN = 'slashloop:app-pair';
const BURN_PREFIX = 'app-pair:burned:';

interface PairPayload {
  /** Supabase user id. */
  s: string;
  /** Email the session is minted for. */
  e: string;
  /** Expiry, epoch seconds. */
  x: number;
  /** Nonce (burned on redeem where KV exists). */
  n: string;
  /** S256 challenge, when the app started the handoff. */
  c?: string;
}

function json(status: number, body: unknown, request: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
}

function secret(): Uint8Array | null {
  // Same server-only fallback chain as media-url.ts / gallery-link.ts.
  const raw =
    process.env.APP_PAIR_SECRET
    || process.env.MEDIA_SIGNING_SECRET
    || process.env.GALLERY_LINK_SECRET
    || process.env.SUPABASE_SECRET_KEY
    || process.env.CRON_SECRET;
  return raw ? new TextEncoder().encode(raw) : null;
}

function supabaseBase(): string {
  return (process.env.SUPABASE_URL ?? '').replace(/\/$/, '');
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function hmacHex(key: Uint8Array, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** base64url(SHA-256(verifier)) — the PKCE S256 transform. */
export async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

export async function mintPairCode(key: Uint8Array, payload: PairPayload): Promise<string> {
  const body = base64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await hmacHex(key, `${DOMAIN}\n${body}`)}`;
}

/** The payload when the code is authentic and unexpired, else null. */
export async function readPairCode(key: Uint8Array, code: string, nowS = Math.floor(Date.now() / 1000)): Promise<PairPayload | null> {
  const match = /^([A-Za-z0-9_-]{8,2048})\.([0-9a-f]{64})$/.exec(code);
  if (!match) return null;
  const [, body, sig] = match;
  if (!constantTimeEqual(sig, await hmacHex(key, `${DOMAIN}\n${body}`))) return null;
  let payload: PairPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as PairPayload;
  } catch {
    return null;
  }
  if (typeof payload?.s !== 'string' || typeof payload.e !== 'string' || typeof payload.n !== 'string') return null;
  if (!Number.isFinite(payload.x) || payload.x < nowS) return null;
  return payload;
}

async function authenticate(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    return await verifySupabaseJwt(token);
  } catch {
    return null;
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function OPTIONS(request: Request): Promise<Response> {
  return corsPreflight(request);
}

// ── config ──────────────────────────────────────────────────────────────────

export async function GET(request: Request): Promise<Response> {
  const supabaseUrl = supabaseBase();
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY ?? '';
  if (!supabaseUrl || !supabaseAnonKey) return json(503, { error: 'not_configured' }, request);
  return json(200, { supabaseUrl, supabaseAnonKey }, request);
}

// ── mint / redeem ───────────────────────────────────────────────────────────

export async function POST(request: Request): Promise<Response> {
  const action = new URL(request.url).searchParams.get('action');
  return action === 'redeem' ? redeem(request) : mint(request);
}

async function mint(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);
  if (!claims.email) return json(400, { error: 'no_email', message: 'This account has no email address to sign the app in with.' }, request);
  const key = secret();
  if (!key) return json(503, { error: 'not_configured' }, request);

  const body = (await readBody(request)) ?? {};
  const challenge = typeof body.challenge === 'string' ? body.challenge : undefined;
  if (challenge !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return json(400, { error: 'invalid_challenge' }, request);
  }

  const expiresAt = Math.floor(Date.now() / 1000) + PAIR_TTL_SECONDS;
  const code = await mintPairCode(key, {
    s: claims.sub,
    e: claims.email,
    x: expiresAt,
    n: base64url(crypto.getRandomValues(new Uint8Array(16))),
    ...(challenge ? { c: challenge } : {}),
  });
  return json(200, { code, link: `slashloop://pair?code=${encodeURIComponent(code)}`, expiresAt }, request);
}

async function redeem(request: Request): Promise<Response> {
  const key = secret();
  const supabaseUrl = supabaseBase();
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!key || !supabaseUrl || !serviceKey || !anonKey) return json(503, { error: 'not_configured' }, request);

  const body = await readBody(request);
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  const payload = code ? await readPairCode(key, code) : null;
  if (!payload) return json(400, { error: 'invalid_code', message: 'This code is invalid or expired. Show a new one and scan again.' }, request);

  if (payload.c) {
    const verifier = typeof body?.verifier === 'string' ? body.verifier : '';
    if (!verifier || !constantTimeEqual(await s256(verifier), payload.c)) {
      return json(400, { error: 'invalid_verifier' }, request);
    }
  }

  const kv = getShardDirectory();
  if (kv) {
    if (await kv.get(BURN_PREFIX + payload.n)) return json(400, { error: 'code_used', message: 'This code was already used. Show a new one.' }, request);
    // KV's floor is 60 s; outlive the code itself.
    await kv.put(BURN_PREFIX + payload.n, '1', { expirationTtl: PAIR_TTL_SECONDS + 60 });
  }

  // One-time token hash for the user's email; the admin endpoint sends nothing.
  const linkRes = await fetch(`${supabaseUrl}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    body: JSON.stringify({ type: 'magiclink', email: payload.e }),
  });
  if (!linkRes.ok) return json(502, { error: 'link_failed' }, request);
  const link = (await linkRes.json()) as { id?: string; hashed_token?: string; properties?: { hashed_token?: string }; user?: { id?: string } };
  const tokenHash = link.properties?.hashed_token ?? link.hashed_token;
  const userId = link.user?.id ?? link.id;
  // The email must still belong to the user who showed the code.
  if (!tokenHash || userId !== payload.s) return json(400, { error: 'invalid_code' }, request);

  const verifyRes = await fetch(`${supabaseUrl}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
  });
  if (!verifyRes.ok) return json(502, { error: 'verify_failed' }, request);
  const session = (await verifyRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    expires_at?: number;
    user?: { id?: string; email?: string };
  };
  if (!session.access_token || !session.refresh_token) return json(502, { error: 'verify_failed' }, request);

  return json(200, {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in ?? 3600,
    expires_at: session.expires_at ?? Math.floor(Date.now() / 1000) + (session.expires_in ?? 3600),
    user: { id: session.user?.id ?? payload.s, email: session.user?.email ?? payload.e },
  }, request);
}
