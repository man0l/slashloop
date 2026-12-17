// /api/app/apple and /api/app/account — the iOS app's App Review pieces
// (SLA-1953). Sign in with Apple only mints a session for an identity token
// Apple signed for this app and this sign-in's nonce; account deletion files
// a request for the token's own user and tells them when it will be done.
// Apple's key endpoint, Supabase and Resend are stubbed with fetch.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realAuth from '../remote/auth.js';
import { setShardDirectory } from '../src/cf/kv.js';

const REAL_AUTH = { ...realAuth };
mock.module('../remote/auth.js', () => ({
  ...REAL_AUTH,
  verifySupabaseJwt: async (token: string) => {
    if (token !== 'alice-token') throw new Error('bad token');
    return { sub: 'user-alice', email: 'alice@example.com' };
  },
}));
afterAll(() => {
  mock.module('../remote/auth.js', () => ({ ...REAL_AUTH }));
});

const { POST, DELETE, resetAppleKeys, verifyAppleIdentityToken, DELETION_DAYS } = await import('./app-pair.js');

const AUD = 'dev.slashloop.app';
const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SECRET_KEY', 'RESEND_API_KEY', 'APPLE_APP_BUNDLE_ID', 'ACCOUNT_DELETION_EMAIL'] as const;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
let resendStatus = 200;

let appleKey: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let appleJwk: Record<string, unknown>;

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes).toString('base64url');
const sha256Hex = async (v: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))).toString('hex');

async function appleToken(claims: Record<string, unknown>, key = appleKey.privateKey, kid = 'k1') {
  const head = b64url(JSON.stringify({ alg: 'RS256', kid }));
  const body = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

async function goodClaims(nonce = 'raw-nonce', extra: Record<string, unknown> = {}) {
  return {
    iss: 'https://appleid.apple.com',
    aud: AUD,
    exp: Math.floor(Date.now() / 1000) + 600,
    sub: 'apple-sub',
    nonce: await sha256Hex(nonce),
    email: 'Alice@Example.com',
    email_verified: 'true',
    ...extra,
  };
}

const appleSignIn = (body: unknown) =>
  POST(new Request('https://api.test/api/app/apple?action=apple', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
const deleteAccount = (token?: string) =>
  DELETE(new Request('https://api.test/api/app/account', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }));

beforeAll(async () => {
  const params = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  appleKey = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  otherKey = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  appleJwk = { ...(await crypto.subtle.exportKey('jwk', appleKey.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.SUPABASE_URL = 'https://sb.test';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SECRET_KEY = 'service-key';
  process.env.RESEND_API_KEY = 're-key';
  delete process.env.APPLE_APP_BUNDLE_ID;
  delete process.env.ACCOUNT_DELETION_EMAIL;
  calls = [];
  resendStatus = 200;
  resetAppleKeys();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url === 'https://appleid.apple.com/auth/keys') return Response.json({ keys: [appleJwk] });
    if (url === 'https://sb.test/auth/v1/admin/generate_link') {
      // A first sign-in: GoTrue signs the email up and says so.
      return Response.json({ id: 'user-new', email: body.email, hashed_token: 'hash-1', verification_type: 'signup' });
    }
    if (url === 'https://sb.test/auth/v1/verify') {
      return Response.json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, expires_at: 1_900_000_000, user: { id: 'user-new', email: 'alice@example.com' } });
    }
    if (url === 'https://api.resend.com/emails') {
      return resendStatus === 200 ? Response.json({ id: 'em-1' }) : new Response('down', { status: resendStatus });
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = realFetch;
  setShardDirectory(undefined);
});

describe('POST /api/app/apple', () => {
  test("an Apple-signed token for this app and nonce signs the token's email in", async () => {
    const res = await appleSignIn({ identityToken: await appleToken(await goodClaims()), nonce: 'raw-nonce' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      access_token: 'at',
      refresh_token: 'rt',
      expires_in: 3600,
      expires_at: 1_900_000_000,
      user: { id: 'user-new', email: 'alice@example.com' },
    });
    const link = calls.find((c) => c.url.endsWith('/admin/generate_link'))!;
    expect(link.body).toEqual({ type: 'magiclink', email: 'alice@example.com' });
    // A signup token must be verified as one.
    expect(calls.find((c) => c.url.endsWith('/auth/v1/verify'))!.body).toEqual({ type: 'signup', token_hash: 'hash-1' });
  });

  test('a token signed by any other key is refused before Supabase is called', async () => {
    const res = await appleSignIn({ identityToken: await appleToken(await goodClaims(), otherKey.privateKey), nonce: 'raw-nonce' });
    expect(res.status).toBe(401);
    expect(calls.some((c) => c.url.startsWith('https://sb.test'))).toBe(false);
  });

  test('wrong nonce, audience, issuer or an expired token is refused', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      { claims: await goodClaims(), nonce: 'other-nonce' },
      { claims: await goodClaims('raw-nonce', { aud: 'com.someone.else' }), nonce: 'raw-nonce' },
      { claims: await goodClaims('raw-nonce', { iss: 'https://evil.test' }), nonce: 'raw-nonce' },
      { claims: await goodClaims('raw-nonce', { exp: now - 1 }), nonce: 'raw-nonce' },
      { claims: await goodClaims('raw-nonce', { nonce: undefined }), nonce: 'raw-nonce' },
    ];
    for (const c of cases) {
      expect(await verifyAppleIdentityToken(await appleToken(c.claims), c.nonce, AUD)).toBeNull();
    }
  });

  test('an unverified or missing email is refused', async () => {
    const unverified = await appleToken(await goodClaims('raw-nonce', { email_verified: 'false' }));
    expect((await appleSignIn({ identityToken: unverified, nonce: 'raw-nonce' })).status).toBe(400);
    const noEmail = await appleToken(await goodClaims('raw-nonce', { email: undefined }));
    expect((await appleSignIn({ identityToken: noEmail, nonce: 'raw-nonce' })).status).toBe(400);
  });

  test('needs both the token and the nonce', async () => {
    expect((await appleSignIn({ nonce: 'raw-nonce' })).status).toBe(400);
    expect((await appleSignIn({ identityToken: 'a.b.c' })).status).toBe(400);
    expect((await appleSignIn({ identityToken: 'garbage', nonce: 'n' })).status).toBe(401);
  });
});

describe('DELETE /api/app/account', () => {
  test('needs a Supabase session', async () => {
    expect((await deleteAccount()).status).toBe(401);
    expect((await deleteAccount('nope')).status).toBe(401);
  });

  test("records the request, tells support, and sends the user a receipt", async () => {
    const store = new Map<string, string>();
    setShardDirectory({ put: async (k: string, v: string) => void store.set(k, v) } as unknown as KVNamespace);
    const res = await deleteAccount('alice-token');
    expect(res.status).toBe(202);
    const data = (await res.json()) as { requested: boolean; completeWithinDays: number };
    expect(data).toMatchObject({ requested: true, completeWithinDays: DELETION_DAYS });
    expect(JSON.parse(store.get('app-account-deletion:user-alice')!)).toMatchObject({ userId: 'user-alice', email: 'alice@example.com' });
    const emails = calls.filter((c) => c.url === 'https://api.resend.com/emails');
    expect(emails.map((e) => e.body.to)).toEqual([['support@slashloop.dev'], ['alice@example.com']]);
    expect(emails[0].body.subject).toBe('Delete my data');
    expect(String(emails[0].body.text)).toContain('user-alice');
  });

  test('still files the request when email is down but KV took it', async () => {
    resendStatus = 503;
    const store = new Map<string, string>();
    setShardDirectory({ put: async (k: string, v: string) => void store.set(k, v) } as unknown as KVNamespace);
    expect((await deleteAccount('alice-token')).status).toBe(202);
    expect(store.has('app-account-deletion:user-alice')).toBe(true);
  });

  test('fails loudly when neither the record nor the email landed', async () => {
    resendStatus = 503;
    const res = await deleteAccount('alice-token');
    expect(res.status).toBe(503);
  });
});
