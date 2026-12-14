import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SignJWT } from 'jose';
import { signMediaUrl, verifyMediaUrl } from './media-url.js';

const PATH = 'ws-1/video-1.mp4';
const ORIGIN = 'https://mcp.example.dev';
const SECRET = 'test-media-secret';

function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

async function legacyJwt(sub: string, expSeconds: number): Promise<string> {
  return new SignJWT({ scope: 'media' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuer('slashloop')
    .setAudience('slashloop:media')
    .setIssuedAt()
    .setExpirationTime(`${expSeconds}s`)
    .sign(new TextEncoder().encode(SECRET));
}

describe('media-url', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MEDIA_SIGNING_SECRET;
    process.env.MEDIA_SIGNING_SECRET = SECRET;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MEDIA_SIGNING_SECRET;
    else process.env.MEDIA_SIGNING_SECRET = saved;
  });

  test('mints exp+sig URLs with no JWT-shaped value (agent redactors strip those)', async () => {
    const url = await signMediaUrl(PATH, 3600, ORIGIN);
    expect(url).toMatch(/^https:\/\/mcp\.example\.dev\/media\/ws-1\/video-1\.mp4\?exp=\d+&sig=[0-9a-f]{64}$/);
    expect(url).not.toContain('eyJ');
    expect(url).not.toContain('t=');
  });

  test('a minted URL verifies for its own path only', async () => {
    const params = paramsOf((await signMediaUrl(PATH, 3600, ORIGIN))!);
    expect(await verifyMediaUrl(PATH, params)).toBe(true);
    expect(await verifyMediaUrl('ws-1/video-2.mp4', params)).toBe(false);
  });

  test('tampered sig or exp is rejected', async () => {
    const params = paramsOf((await signMediaUrl(PATH, 3600, ORIGIN))!);
    const sig = params.get('sig')!;
    const badSig = new URLSearchParams(params);
    badSig.set('sig', (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1));
    expect(await verifyMediaUrl(PATH, badSig)).toBe(false);

    const laterExp = new URLSearchParams(params);
    laterExp.set('exp', String(Number(params.get('exp')) + 86400));
    expect(await verifyMediaUrl(PATH, laterExp)).toBe(false);
  });

  test('expired URLs are rejected', async () => {
    const params = paramsOf((await signMediaUrl(PATH, 3600, ORIGIN))!);
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 3600 * 1000;
    try {
      expect(await verifyMediaUrl(PATH, params)).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });

  test('a different secret cannot verify', async () => {
    const params = paramsOf((await signMediaUrl(PATH, 3600, ORIGIN))!);
    process.env.MEDIA_SIGNING_SECRET = 'other-secret';
    expect(await verifyMediaUrl(PATH, params)).toBe(false);
  });

  test('legacy ?t= JWT links still work until they expire', async () => {
    const ok = new URLSearchParams({ t: await legacyJwt(PATH, 3600) });
    expect(await verifyMediaUrl(PATH, ok)).toBe(true);
    expect(await verifyMediaUrl('ws-1/video-2.mp4', ok)).toBe(false);
  });

  test('missing credentials or no secret configured → rejected', async () => {
    expect(await verifyMediaUrl(PATH, new URLSearchParams())).toBe(false);
    const params = paramsOf((await signMediaUrl(PATH, 3600, ORIGIN))!);
    delete process.env.MEDIA_SIGNING_SECRET;
    const saved2 = [process.env.GALLERY_LINK_SECRET, process.env.SUPABASE_SECRET_KEY, process.env.CRON_SECRET];
    delete process.env.GALLERY_LINK_SECRET;
    delete process.env.SUPABASE_SECRET_KEY;
    delete process.env.CRON_SECRET;
    try {
      expect(await verifyMediaUrl(PATH, params)).toBe(false);
      expect(await signMediaUrl(PATH, 3600, ORIGIN)).toBeNull();
    } finally {
      if (saved2[0] !== undefined) process.env.GALLERY_LINK_SECRET = saved2[0];
      if (saved2[1] !== undefined) process.env.SUPABASE_SECRET_KEY = saved2[1];
      if (saved2[2] !== undefined) process.env.CRON_SECRET = saved2[2];
    }
  });
});
