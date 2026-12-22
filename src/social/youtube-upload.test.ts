import { afterEach, describe, expect, test } from 'bun:test';
import { BadBodyError, isTransientError } from './errors.js';
import { fetchMediaSize } from './fetch.js';
import { YouTubeProvider, youtubeDescription } from './providers/youtube.js';

const URL_ = 'https://media.example.com/clip.mp4';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockMedia(head: () => Response, get: () => Response) {
  const calls: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    calls.push(init.method ?? 'GET');
    return init.method === 'HEAD' ? head() : get();
  }) as never;
  return calls;
}
const partial = () => new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/1314875', 'content-length': '1' } });

describe('fetchMediaSize', () => {
  test('uses the HEAD Content-Length without a second request', async () => {
    const calls = mockMedia(() => new Response(null, { headers: { 'content-length': '42' } }), partial);
    expect(await fetchMediaSize(URL_)).toBe(42);
    expect(calls).toEqual(['HEAD']);
  });

  test('falls back to Content-Range when HEAD has no length or is refused', async () => {
    mockMedia(() => new Response(null), partial);
    expect(await fetchMediaSize(URL_)).toBe(1314875);
    mockMedia(() => new Response(null, { status: 405 }), partial);
    expect(await fetchMediaSize(URL_)).toBe(1314875);
  });

  test('a missing file is a definite failure that names the status', async () => {
    const gone = () => new Response(null, { status: 404 });
    mockMedia(gone, gone);
    const err = await fetchMediaSize(URL_).catch((e) => e);
    expect(err).toBeInstanceOf(BadBodyError);
    expect(isTransientError(err)).toBe(false);
    expect(err.message).toContain('404');
  });

  test('host trouble is transient, so the engine retries', async () => {
    const down = () => new Response(null, { status: 503 });
    mockMedia(down, down);
    expect(isTransientError(await fetchMediaSize(URL_).catch((e) => e))).toBe(true);
    mockMedia(() => { throw new Error('boom'); }, () => { throw new Error('boom'); });
    expect(isTransientError(await fetchMediaSize(URL_).catch((e) => e))).toBe(true);
  });
});

describe('YouTube upload metadata', () => {
  test('never sends < or >, which YouTube rejects', async () => {
    let sent: any;
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      if (init.method === 'HEAD') return new Response(null, { headers: { 'content-length': '42' } });
      sent = JSON.parse(String(init.body));
      return new Response('{}', { headers: { location: 'https://upload.example.com/s' } });
    }) as never;
    await new YouTubeProvider().postPending({
      token: 't',
      post: { id: 'p', message: 'If x > 0\nand y < 3', settings: { tags: ['a<b'] }, media: [{ type: 'video', url: URL_ }] },
      integration: { internalId: 'c', profile: 'c' },
    } as never);
    expect(JSON.stringify(sent.snippet)).not.toMatch(/[<>]/);
    expect(sent.snippet.title).toBe('If x ＞ 0');
    expect(sent.snippet.description).toBe('If x ＞ 0\nand y ＜ 3');
  });

  test('caps the description at 5000 bytes on a character boundary', () => {
    const out = youtubeDescription('a' + '💀'.repeat(2000));
    expect(new TextEncoder().encode(out).length).toBe(4997);
    expect(out).not.toContain('\uFFFD');
  });
});
