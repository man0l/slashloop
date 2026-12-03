// Facebook Pages provider: Login for Business URL, Page-per-account connect,
// publish routing (text / photo / photos / video), no-retry publish calls,
// video polling and permalinks. fetch is stubbed per test.

import { afterEach, describe, expect, test } from 'bun:test';
import { BadBodyError, RefreshTokenError, TransientProviderError } from './errors.js';
import { providerForUrl } from './links.js';
import { FacebookProvider, absoluteFacebookUrl } from './providers/facebook.js';
import type { MediaContent, SocialConfig } from './types.js';

const cfg: SocialConfig = { facebook: { clientId: 'APP', clientSecret: 'SECRET', configId: 'CFG' } };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; method: string; body: URLSearchParams };

function stub(respond: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? 'GET', body: new URLSearchParams(String(init?.body ?? '')) };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return calls;
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function ctx(media: MediaContent[], message = 'hello', pendingData?: Record<string, unknown>) {
  return {
    token: 'PAGE_TOKEN',
    post: { id: 'p1', message, settings: {}, media },
    integration: { internalId: 'PAGE1', profile: 'slashloop' },
    pendingData,
  };
}

describe('facebook provider', () => {
  const provider = new FacebookProvider();

  test('generateAuthUrl opens the Login for Business dialog with the config id', async () => {
    const url = new URL(await provider.generateAuthUrl(cfg, 'https://mcp.slashloop.dev/api/social/callback/facebook', 'ST'));
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v21.0/dialog/oauth');
    expect(url.searchParams.get('client_id')).toBe('APP');
    expect(url.searchParams.get('config_id')).toBe('CFG');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('ST');
    expect(url.searchParams.has('scope')).toBe(false);
  });

  test('generateAuthUrl fails loudly when the app is not configured', async () => {
    await expect(provider.generateAuthUrl({}, 'https://x/cb', 'ST')).rejects.toThrow(/not configured/);
  });

  test('authenticate turns every postable granted Page into its own account', async () => {
    const calls = stub(({ url }) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/oauth/access_token')) {
        return ok({ access_token: u.searchParams.get('grant_type') === 'fb_exchange_token' ? 'LONG' : 'SHORT' });
      }
      if (u.pathname.endsWith('/me/accounts')) {
        expect(u.searchParams.get('access_token')).toBe('LONG');
        return ok({
          data: [
            { id: 'P1', name: 'First', username: 'first', access_token: 'T1', tasks: ['CREATE_CONTENT', 'MANAGE'], picture: { data: { url: 'https://pic/1' } } },
            { id: 'P2', name: 'Analyst only', access_token: 'T2', tasks: ['ANALYZE'] },
            { id: 'P3', name: 'Third', access_token: 'T3' },
          ],
        });
      }
      return new Response('{}', { status: 404 });
    });

    const auth = await provider.authenticate(cfg, 'CODE', 'https://x/cb');
    expect(auth).toMatchObject({ internalId: 'P1', name: 'First', profile: 'first', accessToken: 'T1', picture: 'https://pic/1' });
    expect(auth.expiresIn).toBeUndefined();
    expect(auth.refreshToken).toBeUndefined();
    expect(auth.otherAccounts?.map((a) => [a.internalId, a.profile, a.accessToken])).toEqual([['P3', 'P3', 'T3']]);

    const exchange = new URL(calls[0]!.url);
    expect(exchange.searchParams.get('code')).toBe('CODE');
    expect(exchange.searchParams.get('redirect_uri')).toBe('https://x/cb');
    expect(new URL(calls[1]!.url).searchParams.get('fb_exchange_token')).toBe('SHORT');
  });

  test('authenticate refuses a grant with no Page to post to', async () => {
    stub(({ url }) => (url.includes('/me/accounts') ? ok({ data: [{ id: 'P2', access_token: 'T2', tasks: ['ANALYZE'] }] }) : ok({ access_token: 'X' })));
    await expect(provider.authenticate(cfg, 'CODE', 'https://x/cb')).rejects.toThrow(/No Facebook Page/);
  });

  test('a rejected code exchange is reported as an app-config failure step', async () => {
    stub(() => new Response('{"error":{"message":"Invalid redirect_uri","code":191}}', { status: 400 }));
    const err = await provider.authenticate(cfg, 'CODE', 'https://x/cb').catch((e) => e);
    expect(err).toBeInstanceOf(BadBodyError);
    expect(err.message).toStartWith('code exchange:');
  });

  test('refreshToken always asks for a reconnect (Page tokens do not renew)', async () => {
    await expect(provider.refreshToken()).rejects.toBeInstanceOf(RefreshTokenError);
  });

  test('checkValidity', () => {
    const img = { type: 'image' as const, url: 'https://cdn/a.jpg' };
    const vid = { type: 'video' as const, url: 'https://cdn/a.mp4' };
    expect(provider.checkValidity({ message: '', settings: {}, media: [] })).toMatch(/need text/);
    expect(provider.checkValidity({ message: 'hi', settings: {}, media: [] })).toBe(true);
    expect(provider.checkValidity({ message: '', settings: {}, media: [vid] })).toBe(true);
    expect(provider.checkValidity({ message: '', settings: {}, media: [vid, vid] })).toMatch(/one video/);
    expect(provider.checkValidity({ message: '', settings: {}, media: [vid, img] })).toMatch(/cannot mix/);
    expect(provider.checkValidity({ message: '', settings: {}, media: Array(11).fill(img) })).toMatch(/at most 10/);
  });

  test('text post goes to /feed', async () => {
    const calls = stub(() => ok({ id: 'PAGE1_9' }));
    const res = await provider.postPending(ctx([]));
    expect(res.pendingData).toEqual({ kind: 'post', postId: 'PAGE1_9' });
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v21.0/PAGE1/feed');
    expect(calls[0]!.body.get('message')).toBe('hello');
  });

  test('one photo goes to /photos and keeps the feed post id', async () => {
    const calls = stub(() => ok({ id: 'PHOTO', post_id: 'PAGE1_7' }));
    const res = await provider.postPending(ctx([{ type: 'image', url: 'https://cdn/a.jpg', alt: ' a cat ' }]));
    expect(res.pendingData).toEqual({ kind: 'post', postId: 'PAGE1_7' });
    expect(calls[0]!.url).toEndWith('/PAGE1/photos');
    expect(calls[0]!.body.get('url')).toBe('https://cdn/a.jpg');
    expect(calls[0]!.body.get('message')).toBe('hello');
    expect(calls[0]!.body.get('alt_text_custom')).toBe('a cat');
    expect(calls[0]!.body.has('published')).toBe(false);
  });

  test('several photos upload unpublished, then attach to one /feed post', async () => {
    let n = 0;
    const calls = stub(({ url }) => ok(url.endsWith('/photos') ? { id: `PH${++n}` } : { id: 'PAGE1_5' }));
    const res = await provider.postPending(ctx([
      { type: 'image', url: 'https://cdn/1.jpg' },
      { type: 'image', url: 'https://cdn/2.jpg' },
    ]));
    expect(res.pendingData).toEqual({ kind: 'post', postId: 'PAGE1_5' });
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['photos', 'photos', 'feed']);
    expect(calls[0]!.body.get('published')).toBe('false');
    expect(calls[2]!.body.get('attached_media[0]')).toBe('{"media_fbid":"PH1"}');
    expect(calls[2]!.body.get('attached_media[1]')).toBe('{"media_fbid":"PH2"}');
    expect(calls[2]!.body.get('message')).toBe('hello');
  });

  test('a video goes to /videos by URL with the caption as description', async () => {
    const calls = stub(() => ok({ id: 'VID1' }));
    const res = await provider.postPending(ctx([{ type: 'video', url: 'https://cdn/clip.mp4' }]));
    expect(res.pendingData).toEqual({ kind: 'video', videoId: 'VID1' });
    expect(calls[0]!.url).toEndWith('/PAGE1/videos');
    expect(calls[0]!.body.get('file_url')).toBe('https://cdn/clip.mp4');
    expect(calls[0]!.body.get('description')).toBe('hello');
  });

  test('a publish call is never re-sent after a transient failure', async () => {
    const calls = stub(() => new Response('{"error":{"message":"Service temporarily unavailable","code":2}}', { status: 503 }));
    const err = await provider.postPending(ctx([])).catch((e) => e);
    expect(err).toBeInstanceOf(TransientProviderError);
    expect(calls).toHaveLength(1);
  });

  test('checkPostStatus: posts are ready at once, videos wait for video_status ready', async () => {
    expect((await provider.checkPostStatus(ctx([], '', { kind: 'post', postId: 'PAGE1_1' }))).status).toBe('ready');

    let state = 'processing';
    stub(() => ok({ status: { video_status: state } }));
    const video = ctx([], '', { kind: 'video', videoId: 'VID1' });
    expect((await provider.checkPostStatus(video)).status).toBe('pending');
    state = 'ready';
    expect((await provider.checkPostStatus(video)).status).toBe('ready');
    state = 'error';
    await expect(provider.checkPostStatus(video)).rejects.toBeInstanceOf(BadBodyError);
  });

  test('finalizePost resolves the permalink, falling back to the Page', async () => {
    stub(() => ok({ permalink_url: '/slashloop/videos/123/' }));
    expect(await provider.finalizePost(ctx([], '', { kind: 'video', videoId: 'VID1' }))).toEqual({
      status: 'completed',
      postId: 'VID1',
      releaseUrl: 'https://www.facebook.com/slashloop/videos/123/',
    });

    stub(() => new Response('{"error":{"message":"nope","code":100}}', { status: 400 }));
    expect(await provider.finalizePost(ctx([], '', { kind: 'post', postId: 'PAGE1_1' }))).toEqual({
      status: 'completed',
      postId: 'PAGE1_1',
      releaseUrl: 'https://www.facebook.com/slashloop',
    });
  });

  test('fetchMetrics reads reactions/comments, plus shares on feed posts', async () => {
    const calls = stub(() => ok({ reactions: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } }, shares: { count: 2 } }));
    const base = { token: 'T', releaseUrl: null, integration: { internalId: 'PAGE1', profile: '' } };
    expect(await provider.fetchMetrics({ ...base, releaseId: 'PAGE1_1' })).toEqual({ likes: 12, comments: 3, shares: 2 });
    expect(await provider.fetchMetrics({ ...base, releaseId: 'VID1' })).toEqual({ likes: 12, comments: 3 });
    expect(new URL(calls[1]!.url).searchParams.get('fields')).not.toContain('shares');
  });

  test('classify maps Meta error codes to the engine triad', () => {
    expect(provider.classify('{"error":{"code":190}}', 400)).toBe('refresh-token');
    expect(provider.classify('{"error":{"code":200}}', 403)).toBe('reconnect');
    expect(provider.classify('{"error":{"code":32}}', 400)).toBe('retry');
    expect(provider.classify('{"error":{"code":100}}', 400)).toBe('bad-body');
    expect(provider.classify('{}', 500)).toBe('retry');
  });

  test('links and permalinks', () => {
    expect(providerForUrl('https://www.facebook.com/slashloop/posts/1')).toBe('facebook');
    expect(providerForUrl('https://fb.watch/abc')).toBe('facebook');
    expect(absoluteFacebookUrl('/x/videos/1/')).toBe('https://www.facebook.com/x/videos/1/');
    expect(absoluteFacebookUrl('https://www.facebook.com/1')).toBe('https://www.facebook.com/1');
  });
});
