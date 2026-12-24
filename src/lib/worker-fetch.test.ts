import { afterEach, describe, expect, test } from 'bun:test';
import { mediaFetch, setWorkerFetchers, workerFetcherFor, type ServiceFetcher } from './worker-fetch.js';

const REEL_URL = 'https://reel-remotion.manol-trendafilov.workers.dev/publish/sla1937-tt-B-v2/slides/01.jpg';

function recordingFetcher(calls: string[]): ServiceFetcher {
  return {
    async fetch(input) {
      calls.push(String(input));
      return new Response('jpeg-bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } });
    },
  };
}

afterEach(() => setWorkerFetchers({}));

describe('workerFetcherFor', () => {
  test('matches a bound Worker by its workers.dev script label', () => {
    const fetcher = recordingFetcher([]);
    setWorkerFetchers({ 'reel-remotion': fetcher });
    expect(workerFetcherFor(REEL_URL)).toBe(fetcher);
    expect(workerFetcherFor('https://REEL-REMOTION.manol-trendafilov.workers.dev/x.jpg')).toBe(fetcher);
  });

  test('leaves every other host on the global fetch', () => {
    setWorkerFetchers({ 'reel-remotion': recordingFetcher([]) });
    expect(workerFetcherFor('https://pub-e4ccce480e2345cdb187680757ad6acf.r2.dev/social/a.jpg')).toBeNull();
    expect(workerFetcherFor('https://other.manol-trendafilov.workers.dev/a.jpg')).toBeNull();
    expect(workerFetcherFor('https://reel-remotion.example.com/a.jpg')).toBeNull();
    expect(workerFetcherFor('https://reel-remotion.workers.dev/a.jpg')).toBeNull();
    expect(workerFetcherFor('not a url')).toBeNull();
  });

  test('skips bindings that are not configured (Node/Bun runtimes, local dev)', () => {
    setWorkerFetchers({ 'reel-remotion': undefined });
    expect(workerFetcherFor(REEL_URL)).toBeNull();
  });
});

describe('mediaFetch', () => {
  test('routes a bound Worker URL through the binding, init included', async () => {
    const calls: string[] = [];
    setWorkerFetchers({ 'reel-remotion': recordingFetcher(calls) });
    const response = await mediaFetch(REEL_URL, { headers: { Range: 'bytes=0-0' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('jpeg-bytes');
    expect(calls).toEqual([REEL_URL]);
  });
});
