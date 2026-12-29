import { afterEach, describe, expect, it } from 'bun:test';

import { TikTokProvider } from './providers/tiktok.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Fields TikTok serves under user.info.basic; anything else needs a scope we don't request. */
const BASIC_FIELDS = new Set(['open_id', 'union_id', 'avatar_url', 'avatar_url_100', 'avatar_large_url', 'display_name']);

function stubTikTok(user: Record<string, unknown>) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/oauth/token/')) {
      return Response.json({ access_token: 'at', refresh_token: 'rt', expires_in: 86400, open_id: 'open-1' });
    }
    const fields = (url.searchParams.get('fields') ?? '').split(',');
    if (fields.some((field) => !BASIC_FIELDS.has(field))) {
      return Response.json({ error: { code: 'scope_not_authorized', message: 'scope' } }, { status: 401 });
    }
    return Response.json({ data: { user } });
  }) as typeof fetch;
}

const cfg = { tiktok: { clientId: 'key', clientSecret: 'secret' } };

describe('TikTok connect', () => {
  it('always shows the consent page so another account can be picked', async () => {
    const url = new URL(await new TikTokProvider().generateAuthUrl(cfg, 'https://x/cb', 'state'));
    expect(url.searchParams.get('disable_auto_auth')).toBe('1');
  });

  it('completes with only the scopes the app requests', async () => {
    const provider = new TikTokProvider();
    expect(provider.scopes).toEqual(['user.info.basic', 'video.upload', 'video.list']);
    stubTikTok({ open_id: 'open-1', display_name: 'Demo User', avatar_url: 'https://x/a.jpg' });
    const auth = await provider.authenticate(cfg, 'code', 'https://x/cb', 'state');
    expect(auth).toMatchObject({ internalId: 'open1', name: 'Demo User', profile: 'Demo User', picture: 'https://x/a.jpg' });
  });

  it('falls back to the open id when there is no display name', async () => {
    stubTikTok({ open_id: 'open-1' });
    const auth = await new TikTokProvider().authenticate(cfg, 'code', 'https://x/cb', 'state');
    expect(auth).toMatchObject({ name: 'TikTok account', profile: 'open1' });
  });
});
