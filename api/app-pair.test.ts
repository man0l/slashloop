// /api/app/* — the iOS app sign-in handoff (SLA-1953). A code minted for a
// signed-in user redeems once into a Supabase session for that same user; a
// code bound to a PKCE challenge needs the verifier; tampered, expired and
// cross-user codes never mint a session. Only the Supabase token check and
// the two Supabase auth endpoints are stubbed (auth put back in afterAll).
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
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

const { GET, POST, readPairCode, mintPairCode, s256, PAIR_TTL_SECONDS } = await import('./app-pair.js');

const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SECRET_KEY', 'APP_PAIR_SECRET'] as const;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let supabaseCalls: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
let linkUserId = 'user-alice';

const post = (path: string, body: unknown, token?: string) =>
  POST(
    new Request(`https://api.test${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
  );
const mint = (body: unknown = {}, token = 'alice-token') => post('/api/app/pair?action=mint', body, token);
const redeem = (body: unknown) => post('/api/app/pair/redeem?action=redeem', body);

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.SUPABASE_URL = 'https://sb.test';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SECRET_KEY = 'service-key';
  process.env.APP_PAIR_SECRET = 'pair-secret';
  supabaseCalls = [];
  linkUserId = 'user-alice';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    supabaseCalls.push({ url, body, headers: new Headers(init?.headers) });
    if (url === 'https://sb.test/auth/v1/admin/generate_link') {
      return Response.json({ id: linkUserId, email: body.email, hashed_token: 'hash-123' });
    }
    if (url === 'https://sb.test/auth/v1/verify') {
      return Response.json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, expires_at: 1_900_000_000, user: { id: linkUserId, email: 'alice@example.com' } });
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

describe('GET /api/app/config', () => {
  test('hands the app the public Supabase URL and anon key only', async () => {
    const res = await GET(new Request('https://api.test/api/app/config'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ supabaseUrl: 'https://sb.test', supabaseAnonKey: 'anon-key' });
  });
});

describe('POST /api/app/pair (mint)', () => {
  test('needs a Supabase session', async () => {
    expect((await mint({}, 'nope')).status).toBe(401);
  });

  test('returns a short-lived code and the slashloop:// link the QR encodes', async () => {
    const res = await mint();
    expect(res.status).toBe(200);
    const data = (await res.json()) as { code: string; link: string; expiresAt: number };
    expect(data.link).toBe(`slashloop://pair?code=${encodeURIComponent(data.code)}`);
    expect(data.expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(PAIR_TTL_SECONDS);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  test('rejects a malformed challenge', async () => {
    expect((await mint({ challenge: 'short' })).status).toBe(400);
  });
});

describe('POST /api/app/pair/redeem', () => {
  test('a QR code redeems into a session for the user who showed it', async () => {
    const { code } = (await (await mint()).json()) as { code: string };
    const res = await redeem({ code });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      access_token: 'at',
      refresh_token: 'rt',
      expires_in: 3600,
      expires_at: 1_900_000_000,
      user: { id: 'user-alice', email: 'alice@example.com' },
    });
    const [link, verify] = supabaseCalls;
    expect(link.body).toEqual({ type: 'magiclink', email: 'alice@example.com' });
    expect(link.headers.get('apikey')).toBe('service-key');
    expect(verify.body).toEqual({ type: 'magiclink', token_hash: 'hash-123' });
    // The service key never goes to the public verify endpoint.
    expect(verify.headers.get('apikey')).toBe('anon-key');
  });

  test('a tampered code is refused before Supabase is called', async () => {
    const { code } = (await (await mint()).json()) as { code: string };
    const [body, sig] = code.split('.');
    const forged = `${body.slice(0, -2)}AA.${sig}`;
    expect((await redeem({ code: forged })).status).toBe(400);
    expect((await redeem({ code: 'garbage' })).status).toBe(400);
    expect(supabaseCalls).toHaveLength(0);
  });

  test('an expired code is refused', async () => {
    const key = new TextEncoder().encode('pair-secret');
    const code = await mintPairCode(key, { s: 'user-alice', e: 'alice@example.com', x: Math.floor(Date.now() / 1000) - 1, n: 'n1' });
    expect(await readPairCode(key, code)).toBeNull();
    expect((await redeem({ code })).status).toBe(400);
  });

  test('a code signed with another secret is refused', async () => {
    const other = await mintPairCode(new TextEncoder().encode('other'), { s: 'user-alice', e: 'alice@example.com', x: Math.floor(Date.now() / 1000) + 60, n: 'n1' });
    expect((await redeem({ code: other })).status).toBe(400);
  });

  test('an app-bound code needs the matching PKCE verifier', async () => {
    const verifier = 'v'.repeat(64);
    const { code } = (await (await mint({ challenge: await s256(verifier) })).json()) as { code: string };
    expect(((await (await redeem({ code })).json()) as { error: string }).error).toBe('invalid_verifier');
    expect(((await (await redeem({ code, verifier: 'w'.repeat(64) })).json()) as { error: string }).error).toBe('invalid_verifier');
    expect((await redeem({ code, verifier })).status).toBe(200);
  });

  test('where KV is bound a code redeems only once', async () => {
    const store = new Map<string, string>();
    setShardDirectory({
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
    } as unknown as KVNamespace);
    const { code } = (await (await mint()).json()) as { code: string };
    expect((await redeem({ code })).status).toBe(200);
    const again = await redeem({ code });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe('code_used');
  });

  test('no session when the email now belongs to someone else', async () => {
    linkUserId = 'user-mallory';
    const { code } = (await (await mint()).json()) as { code: string };
    expect((await redeem({ code })).status).toBe(400);
    expect(supabaseCalls.some((c) => c.url.endsWith('/verify'))).toBe(false);
  });
});

describe('/app/pair page', () => {
  test('signs in through the allow-listed /login round-trip and only mints for the app with a challenge', async () => {
    const { appPairPage } = await import('../remote/pages.js');
    const html = appPairPage();
    expect(html).toContain("'/login?redirect=' + encodeURIComponent(location.pathname + location.search)");
    expect(html).toContain("fetch('/api/app/pair'");
    expect(html).toContain('/^[A-Za-z0-9_-]{43}$/.test(challenge)');
    // The page only ever hands the code to the link the server minted.
    expect(html).toContain('location.href = data.link');
  });

  test('offers the App Store install (badge + QR) on the QR page, not during in-app sign-in', async () => {
    const { appPairPage, APP_STORE_URL } = await import('../remote/pages.js');
    const html = appPairPage();
    expect(APP_STORE_URL).toBe('https://apps.apple.com/app/id6848631972');
    expect(html).toContain(`href="${APP_STORE_URL}"`);
    expect(html).toContain(`QRCode.toCanvas(document.getElementById('storeQr'), "${APP_STORE_URL}"`);
    expect(html).toContain("document.getElementById('getApp').style.display = 'none'");
  });
});
