import { describe, expect, test } from 'bun:test';
import { YouTubeProvider, youtubeLocalizations } from './providers/youtube.js';

type Captured = { url: string; body: Record<string, any> };

async function startUpload(settings: Record<string, unknown>): Promise<Captured> {
  const realFetch = globalThis.fetch;
  let captured: Captured | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') return new Response(null, { headers: { 'content-length': '1234' } });
    captured = { url: String(url), body: JSON.parse(String(init?.body)) };
    return new Response('{}', { headers: { location: 'https://upload.example/session' } });
  }) as never;
  try {
    await new YouTubeProvider().postPending({
      token: 't',
      post: { id: 'p', message: 'Hook line\nEnglish description', settings, media: [{ type: 'video', url: 'https://example.com/v.mp4' }] },
      integration: { internalId: 'c', profile: 'c' },
    } as never);
  } finally {
    globalThis.fetch = realFetch;
  }
  return captured!;
}

describe('youtubeLocalizations', () => {
  test('keeps valid tags with a title, trims titles to 100 chars', () => {
    const out = youtubeLocalizations({
      es: { title: 'Hola', description: 'Descripción' },
      'pt-PT': { title: 'x'.repeat(150) },
      vi: { title: '  ' },
      'not a tag': { title: 'nope' },
      ar: 'oops',
    });
    expect(Object.keys(out!)).toEqual(['es', 'pt-PT']);
    expect(out!['pt-PT'].title).toHaveLength(100);
    expect(out!['pt-PT'].description).toBe('');
  });

  test('undefined for missing or unusable input', () => {
    expect(youtubeLocalizations(undefined)).toBeUndefined();
    expect(youtubeLocalizations([])).toBeUndefined();
    expect(youtubeLocalizations({ es: { description: 'no title' } })).toBeUndefined();
  });
});

describe('YouTube postPending localizations', () => {
  test('sends localizations with English as the default language', async () => {
    const { url, body } = await startUpload({ localizations: { es: { title: 'Hola', description: 'Desc' }, vi: { title: 'Xin chào', description: 'Mô tả' } } });
    expect(url).toContain('part=snippet,status,localizations');
    expect(body.snippet.defaultLanguage).toBe('en');
    expect(body.snippet.defaultAudioLanguage).toBe('en');
    expect(body.localizations).toEqual({ es: { title: 'Hola', description: 'Desc' }, vi: { title: 'Xin chào', description: 'Mô tả' } });
  });

  test('drops a localization for the default language itself', async () => {
    const { body } = await startUpload({ defaultLanguage: 'es', localizations: { es: { title: 'Hola' }, vi: { title: 'Xin chào' } } });
    expect(body.snippet.defaultLanguage).toBe('es');
    expect(Object.keys(body.localizations)).toEqual(['vi']);
  });

  test('defaultLanguage alone sets the language without localizations', async () => {
    const { url, body } = await startUpload({ defaultLanguage: 'en' });
    expect(url).toContain('part=snippet,status&');
    expect(body.snippet.defaultLanguage).toBe('en');
    expect(body.localizations).toBeUndefined();
  });

  test('posts without either keep the old request', async () => {
    const { url, body } = await startUpload({});
    expect(url).toContain('part=snippet,status&');
    expect(body.snippet.defaultLanguage).toBeUndefined();
    expect(body.localizations).toBeUndefined();
  });
});
