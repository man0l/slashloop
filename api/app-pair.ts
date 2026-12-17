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
//   POST /api/app/apple         → a Supabase session for a Sign in with Apple
//                                 identity token. body { identityToken, nonce }
//   DELETE /api/app/account     → files an account-deletion request for the
//                                 Bearer token's user (App Review 5.1.1(v)).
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
import { sendEmail } from '../src/lib/email.js';

export const PAIR_TTL_SECONDS = 120;
const DOMAIN = 'slashloop:app-pair';
const BURN_PREFIX = 'app-pair:burned:';
const DELETION_PREFIX = 'app-account-deletion:';
/** The data-deletion policy's promise (slashloop.dev/data-deletion). */
export const DELETION_DAYS = 30;
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';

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
  if (action === 'redeem') return redeem(request);
  if (action === 'apple') return apple(request);
  return mint(request);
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

  // The email must still belong to the user who showed the code.
  const minted = await mintSession(payload.e, payload.s);
  if ('error' in minted) return json(minted.error === 'user_mismatch' ? 400 : 502, { error: minted.error === 'user_mismatch' ? 'invalid_code' : minted.error }, request);
  return json(200, minted, request);
}

/**
 * A normal Supabase session for `email`, minted the way a magic link would be:
 * the admin API makes a one-time token hash (it sends nothing; for an email
 * with no account it signs one up) and /auth/v1/verify trades it in. With
 * `expectUserId`, the email must still belong to that user.
 */
export async function mintSession(email: string, expectUserId?: string) {
  const supabaseUrl = supabaseBase();
  const serviceKey = process.env.SUPABASE_SECRET_KEY!;
  const anonKey = process.env.SUPABASE_ANON_KEY!;

  const linkRes = await fetch(`${supabaseUrl}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    body: JSON.stringify({ type: 'magiclink', email }),
  });
  if (!linkRes.ok) return { error: 'link_failed' as const };
  const link = (await linkRes.json()) as {
    id?: string;
    hashed_token?: string;
    verification_type?: string;
    properties?: { hashed_token?: string; verification_type?: string };
    user?: { id?: string };
  };
  const tokenHash = link.properties?.hashed_token ?? link.hashed_token;
  const userId = link.user?.id ?? link.id;
  if (!tokenHash) return { error: 'link_failed' as const };
  if (expectUserId !== undefined && userId !== expectUserId) return { error: 'user_mismatch' as const };
  // A first sign-in comes back as a signup token, which only verifies as one.
  const type = link.properties?.verification_type ?? link.verification_type ?? 'magiclink';

  const verifyRes = await fetch(`${supabaseUrl}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ type, token_hash: tokenHash }),
  });
  if (!verifyRes.ok) return { error: 'verify_failed' as const };
  const session = (await verifyRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    expires_at?: number;
    user?: { id?: string; email?: string };
  };
  if (!session.access_token || !session.refresh_token) return { error: 'verify_failed' as const };

  return {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in ?? 3600,
    expires_at: session.expires_at ?? Math.floor(Date.now() / 1000) + (session.expires_in ?? 3600),
    user: { id: session.user?.id ?? userId ?? '', email: session.user?.email ?? email },
  };
}

// ── Sign in with Apple ──────────────────────────────────────────────────────
//
// App Review 4.8: an app offering Google sign-in must offer Sign in with Apple
// too. The app sends Apple's identity token; we check it against Apple's
// published keys and sign the token's (Apple-verified) email in, creating the
// slashloop account on first use like any other sign-in.

interface AppleClaims {
  iss?: string;
  aud?: string;
  exp?: number;
  sub?: string;
  nonce?: string;
  email?: string;
  email_verified?: boolean | string;
}

interface AppleJwk {
  kty: string;
  kid?: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}
let appleKeys: { keys: AppleJwk[]; at: number } | null = null;

async function appleJwk(kid: string): Promise<AppleJwk | null> {
  const fresh = appleKeys && Date.now() - appleKeys.at < 3_600_000;
  if (!fresh || !appleKeys!.keys.some((k) => k.kid === kid)) {
    const res = await fetch(APPLE_KEYS_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    appleKeys = { keys: ((await res.json()) as { keys?: AppleJwk[] }).keys ?? [], at: Date.now() };
  }
  return appleKeys!.keys.find((k) => k.kid === kid) ?? null;
}

/** Test hook: forget the cached Apple keys. */
export function resetAppleKeys(): void {
  appleKeys = null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The claims of an Apple identity token issued to this app for `rawNonce`,
 * or null when the signature, issuer, audience, expiry or nonce is wrong.
 */
export async function verifyAppleIdentityToken(
  token: string,
  rawNonce: string,
  audience: string,
  nowS = Math.floor(Date.now() / 1000),
): Promise<AppleClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let claims: AppleClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;
  const jwk = await appleJwk(header.kid);
  if (!jwk) return null;
  // The project's lib has no DOM JsonWebKey type, so pin the JWK overload.
  const importJwk = crypto.subtle.importKey as (
    format: 'jwk', key: AppleJwk, algorithm: { name: string; hash: string }, extractable: boolean, usages: string[],
  ) => Promise<CryptoKey>;
  const key = await importJwk.call(crypto.subtle, 'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    fromBase64url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;
  if (claims.iss !== APPLE_ISSUER || claims.aud !== audience) return null;
  if (!Number.isFinite(claims.exp) || claims.exp! < nowS) return null;
  // The app hands Apple SHA-256(rawNonce) and keeps rawNonce, so a token
  // lifted from another sign-in can't be replayed here.
  if (!claims.nonce || !constantTimeEqual(claims.nonce, await sha256Hex(rawNonce))) return null;
  return claims;
}

async function apple(request: Request): Promise<Response> {
  if (!supabaseBase() || !process.env.SUPABASE_SECRET_KEY || !process.env.SUPABASE_ANON_KEY) {
    return json(503, { error: 'not_configured' }, request);
  }
  const body = await readBody(request);
  const identityToken = typeof body?.identityToken === 'string' ? body.identityToken : '';
  const nonce = typeof body?.nonce === 'string' ? body.nonce : '';
  if (!identityToken || !nonce) return json(400, { error: 'invalid_request' }, request);

  const audience = process.env.APPLE_APP_BUNDLE_ID || 'dev.slashloop.app';
  const claims = await verifyAppleIdentityToken(identityToken, nonce, audience);
  if (!claims) return json(401, { error: 'invalid_token', message: 'Apple sign-in could not be verified. Try again.' }, request);
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  if (!claims.email || !verified) {
    return json(400, { error: 'no_email', message: 'Your Apple ID did not share an email address. Sign in another way.' }, request);
  }

  const minted = await mintSession(claims.email.toLowerCase());
  return 'error' in minted ? json(502, { error: minted.error }, request) : json(200, minted, request);
}

// ── account deletion ────────────────────────────────────────────────────────
//
// App Review 5.1.1(v): an app that can create an account must let people
// start deleting it in the app. Deletion itself follows the data-deletion
// policy (support deletes everything within DELETION_DAYS), so this files
// the request: a KV record and an email to support, plus a receipt to the
// user. It succeeds when at least one of the record or the email landed.

export async function DELETE(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const requestedAt = new Date().toISOString();
  let recorded = false;
  const kv = getShardDirectory();
  if (kv) {
    try {
      await kv.put(DELETION_PREFIX + claims.sub, JSON.stringify({ userId: claims.sub, email: claims.email ?? null, requestedAt, source: 'ios-app' }));
      recorded = true;
    } catch {
      recorded = false;
    }
  }

  const who = `${claims.email ?? '(no email)'} (user ${claims.sub})`;
  const support = await sendEmail({
    to: process.env.ACCOUNT_DELETION_EMAIL || 'support@slashloop.dev',
    subject: 'Delete my data',
    text: `Account deletion requested in the iPhone app at ${requestedAt}.\n\nUser: ${who}\n\nDelete the account and all its data within ${DELETION_DAYS} days (slashloop.dev/data-deletion).`,
    html: `<p>Account deletion requested in the iPhone app at ${requestedAt}.</p><p>User: ${escapeHtml(who)}</p><p>Delete the account and all its data within ${DELETION_DAYS} days (<a href="https://slashloop.dev/data-deletion">data-deletion policy</a>).</p>`,
  });
  if (!recorded && !support.sent) return json(503, { error: 'not_recorded', message: 'We could not file the request. Try again, or email support@slashloop.dev.' }, request);

  if (claims.email) {
    await sendEmail({
      to: claims.email,
      subject: 'We received your request to delete your Slashloop account',
      text: `We received your request to delete your Slashloop account and its data. We will finish within ${DELETION_DAYS} days and email you when it is done. If you did not ask for this, reply to support@slashloop.dev.`,
      html: `<p>We received your request to delete your Slashloop account and its data. We will finish within ${DELETION_DAYS} days and email you when it is done.</p><p>If you did not ask for this, reply to support@slashloop.dev.</p>`,
    });
  }
  return json(202, { requested: true, requestedAt, completeWithinDays: DELETION_DAYS }, request);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
