import { describe, expect, test } from 'bun:test';
import { YouTubeProvider } from './providers/youtube.js';

/** The status object of the videos.insert call that starts the upload. */
async function insertStatus(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
  const realFetch = globalThis.fetch;
  let status: Record<string, unknown> | undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('uploadType=resumable')) {
      status = JSON.parse(String(init?.body)).status;
      return new Response('', { headers: { location: 'https://upload.example.com/session' } });
    }
    return new Response(new Uint8Array(1), { status: 206, headers: { 'content-length': '1', 'content-range': 'bytes 0-0/1000' } });
  }) as never;
  try {
    await new YouTubeProvider().postPending({
      token: 't',
      post: { id: 'p1', message: 'cap', settings, media: [{ type: 'video', url: 'https://cdn.example.com/clip.mp4' }] },
      integration: { internalId: 'UC1', profile: 'chan' },
    } as never);
  } finally {
    globalThis.fetch = realFetch;
  }
  return status!;
}

describe('YouTube AI label', () => {
  test('madeWithAi discloses altered or synthetic content', async () => {
    expect((await insertStatus({ madeWithAi: true })).containsSyntheticMedia).toBe(true);
  });

  test('without it, or with junk, the field is not sent', async () => {
    for (const madeWithAi of [undefined, false, 'false']) {
      expect(await insertStatus({ madeWithAi })).not.toHaveProperty('containsSyntheticMedia');
    }
  });
});
