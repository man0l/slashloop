import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TikTokProvider } from './providers/tiktok.js';

const realFetch = globalThis.fetch;
const ENV_KEYS = ['R2_THUMB_PUBLIC_BASE', 'R2_PUBLIC_BASE'] as const;
const realEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (realEnv[k] === undefined) delete process.env[k];
    else process.env[k] = realEnv[k];
  }
});

/** TikTok with only video.upload granted: Direct Post calls are refused. */
function stubTikTok() {
  const calls: Array<{ path: string; body: Record<string, any> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'open.tiktokapis.com') {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      calls.push({ path: url.pathname, body });
      if (url.pathname === '/v2/post/publish/video/init/' || body.post_mode === 'DIRECT_POST') {
        return Response.json({ error: { code: 'scope_not_authorized', message: 'scope' } }, { status: 401 });
      }
      return Response.json({ data: { publish_id: 'pub-1', upload_url: 'https://upload.example/session' }, error: { code: 'ok' } });
    }
    if (url.hostname === 'upload.example') return new Response('', { status: 201 });
    return new Response(init?.method === 'HEAD' ? null : new Uint8Array(1000), {
      status: init?.method === 'HEAD' ? 200 : 206,
      headers: { 'content-length': '1000', 'content-range': 'bytes 0-999/1000' },
    });
  }) as typeof fetch;
  return calls;
}

const ctx = (media: Array<{ type: string; url: string }>) =>
  ({ token: 'TOK', integration: { internalId: 'i' }, post: { id: 'p1', message: 'Caption', settings: {}, media } }) as any;

describe('TikTok drafts', () => {
  it('uploads a video through the inbox endpoint with source_info only', async () => {
    const calls = stubTikTok();
    const result = await new TikTokProvider().postPending(ctx([{ type: 'video', url: 'https://cdn.example/clip.mp4' }]));
    expect(result).toEqual({ pendingData: { publishId: 'pub-1' } });
    expect(calls).toEqual([
      {
        path: '/v2/post/publish/inbox/video/init/',
        body: { source_info: { source: 'FILE_UPLOAD', video_size: 1000, chunk_size: 1000, total_chunk_count: 1 } },
      },
    ]);
  });

  it('sends photos as MEDIA_UPLOAD without a privacy level', async () => {
    const calls = stubTikTok();
    await new TikTokProvider().postPending(ctx([{ type: 'image', url: 'https://cdn.example/a.jpg' }]));
    expect(calls[0].path).toBe('/v2/post/publish/content/init/');
    expect(calls[0].body).toMatchObject({ post_mode: 'MEDIA_UPLOAD', media_type: 'PHOTO' });
    expect(calls[0].body.post_info).toEqual({ title: 'Caption', description: 'Caption' });
  });

  it('passes photos already on the public base straight to TikTok', async () => {
    process.env.R2_THUMB_PUBLIC_BASE = 'https://media.example.dev/';
    const calls = stubTikTok();
    await new TikTokProvider().postPending(ctx([{ type: 'image', url: 'https://media.example.dev/social/1-a.jpg' }]));
    expect(calls[0].body.source_info.photo_images).toEqual(['https://media.example.dev/social/1-a.jpg']);
  });

  it('refuses a photo on another host that cannot be copied to the public base', async () => {
    process.env.R2_THUMB_PUBLIC_BASE = 'https://media.example.dev';
    const calls = stubTikTok();
    globalThis.fetch = (async () => new Response('gone', { status: 404 })) as unknown as typeof fetch;
    await expect(new TikTokProvider().postPending(ctx([{ type: 'image', url: 'https://pub-old.r2.dev/social/1-a.jpg' }]))).rejects.toThrow(
      'Could not copy a photo to the media host',
    );
    expect(calls).toEqual([]);
  });

  it('leaves photo URLs alone when no public base is configured', async () => {
    const calls = stubTikTok();
    await new TikTokProvider().postPending(ctx([{ type: 'image', url: 'https://cdn.example/a.jpg' }]));
    expect(calls[0].body.source_info.photo_images).toEqual(['https://cdn.example/a.jpg']);
  });
});
