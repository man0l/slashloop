import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { hook, listOwnOutliers, thumbnail } from './showcase.js';
import { GET } from '../../api/showcase-own.js';

let db: Database;

const migration = (f: string) => db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
const epoch = (iso: string) => Date.parse(iso) / 1000;
const NOW = Date.parse('2026-12-06T12:00:00Z');

function addIntegration(id: string, owner: string, provider: string, profile: string) {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'x', 0, 0)`,
    [id, owner, provider, id, profile, profile],
  );
}

let seq = 0;
function addPost(
  integration: string,
  views: number | null,
  publishedAt: string,
  opts: { owner?: string; state?: string; url?: string | null; content?: string; media?: unknown[] } = {},
) {
  const id = `p${++seq}`;
  db.run(
    `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, media, attempts, created_at, updated_at,
                               published_at, release_url, views, likes, metrics_synced_at)
     VALUES (?, 'g', ?, ?, (SELECT provider FROM social_integrations WHERE id = ?), ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 3, ?)`,
    [
      id,
      opts.owner ?? 'us',
      integration,
      integration,
      opts.state ?? 'PUBLISHED',
      epoch(publishedAt),
      opts.content ?? `post ${id} #tag`,
      JSON.stringify(opts.media ?? []),
      epoch(publishedAt),
      opts.url === undefined ? `https://www.instagram.com/reel/${id}/` : opts.url,
      views,
      epoch('2026-12-06T09:00:00Z') + seq,
    ],
  );
  return id;
}

beforeEach(() => {
  seq = 0;
  db = new Database(':memory:');
  for (const f of ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql']) migration(f);
  db.exec('CREATE TABLE "Workspace" ("id" TEXT NOT NULL PRIMARY KEY, "ownerId" TEXT)');
  db.run('INSERT INTO "Workspace" (id, "ownerId") VALUES (?, ?), (?, ?)', ['ws-us', 'us', 'ws-them', 'them']);
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  addIntegration('ig', 'us', 'instagram', 'alicemoger');
  addIntegration('yt', 'us', 'youtube', 'mathlynotes');
  addIntegration('ig-them', 'them', 'instagram', 'customer');
});
afterEach(() => db.close());

describe('listOwnOutliers', () => {
  test('recent 1K+ posts newest first, scored against their account median', async () => {
    for (const v of [100, 200, 300]) addPost('ig', v, '2026-11-01T10:00:00Z');
    const big = addPost('ig', 51_000, '2026-12-04T10:00:00Z');
    const mid = addPost('ig', 2_000, '2026-12-05T10:00:00Z');
    addPost('ig', 999, '2026-12-05T11:00:00Z'); // under the bar

    const r = await listOwnOutliers(['ws-us'], { now: NOW });
    expect(r.reels.map((x) => x.id)).toEqual([mid, big]);
    // ig views: 100,200,300,999,2000,51000 → median (300+999)/2 = 650
    expect(r.reels[1]).toMatchObject({ handle: 'alicemoger', provider: 'instagram', views: 51_000, score: Math.round((51_000 / 650) * 10) / 10 });
    expect(r.totals).toEqual({ posts: 6, views: 100 + 200 + 300 + 51_000 + 2_000 + 999, accounts: 1 });
    expect(r.syncedAt).toBe(new Date((epoch('2026-12-06T09:00:00Z') + 6) * 1000).toISOString());
  });

  test('old breakouts fall out of the window; medians still count them', async () => {
    const old = addPost('yt', 5_000, '2026-10-01T10:00:00Z', { url: 'https://www.youtube.com/watch?v=abcdefghijk' });
    const recent = addPost('yt', 1_200, '2026-12-01T10:00:00Z', { url: 'https://www.youtube.com/watch?v=OR9rsM-EEHo' });
    const r = await listOwnOutliers(['ws-us'], { now: NOW, minScore: 0 });
    expect(r.reels.map((x) => x.id)).toEqual([recent]);
    expect(r.reels.map((x) => x.id)).not.toContain(old);
    expect(r.reels[0].score).toBe(Math.round((1_200 / 3_100) * 10) / 10);
    expect(r.reels[0].thumb).toBe('https://i.ytimg.com/vi/OR9rsM-EEHo/hqdefault.jpg');
  });

  test('1K on an account that always does 1K is not an outlier', async () => {
    for (const v of [1_000, 1_100, 1_200]) addPost('yt', v, '2026-11-20T10:00:00Z', { url: 'https://www.youtube.com/watch?v=abcdefghijk' });
    const steady = addPost('yt', 1_300, '2026-12-05T10:00:00Z', { url: 'https://www.youtube.com/watch?v=abcdefghijk' });
    const spike = addPost('yt', 2_400, '2026-12-04T10:00:00Z', { url: 'https://www.youtube.com/watch?v=abcdefghijk' });
    const ids = (await listOwnOutliers(['ws-us'], { now: NOW })).reels.map((x) => x.id);
    // median of 1000,1100,1200,1300,2400 = 1200: the spike is 2x, the steady post 1.1x
    expect(ids).toEqual([spike]);
    expect(ids).not.toContain(steady);
  });

  test("never serves another owner's posts, unpublished rows or rows without a permalink", async () => {
    for (const v of [100, 100]) addPost('ig', v, '2026-11-01T10:00:00Z');
    addPost('ig-them', 90_000, '2026-12-05T10:00:00Z', { owner: 'them' });
    addPost('ig', 90_000, '2026-12-05T10:00:00Z', { state: 'ERROR' });
    addPost('ig', 90_000, '2026-12-05T10:00:00Z', { url: null });
    const ok = addPost('ig', 1_500, '2026-12-05T10:00:00Z');
    const r = await listOwnOutliers(['ws-us'], { now: NOW });
    expect(r.reels.map((x) => x.id)).toEqual([ok]);
    expect(r.totals.posts).toBe(3);
    expect((await listOwnOutliers(['nope'], { now: NOW })).reels).toEqual([]);
  });
});

describe('card fields', () => {
  test('hook is the first caption line without its hashtag pile', () => {
    expect(hook('she wants his number now #storytime #glowup #btw')).toBe('she wants his number now');
    expect(hook('\nTwo equations, three letters ⏱️\nRename x → a\n#desmos')).toBe('Two equations, three letters ⏱️');
  });

  test('thumbnail prefers the published cover, then the YouTube still, else none', () => {
    const media = JSON.stringify([{ type: 'video', url: 'https://r2.dev/a.mp4', thumbnail: 'https://r2.dev/a.jpg' }]);
    expect(thumbnail(media, 'instagram', 'https://www.instagram.com/reel/x/')).toBe('https://r2.dev/a.jpg');
    expect(thumbnail('[]', 'youtube', 'https://www.youtube.com/shorts/abcdefghijk')).toBe('https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg');
    expect(thumbnail('not json', 'instagram', 'https://www.instagram.com/reel/x/')).toBeNull();
  });
});

describe('GET /api/showcase/own', () => {
  test('public, cached, CORS-open, scoped to SHOWCASE_WORKSPACE_IDS', async () => {
    const prev = process.env.SHOWCASE_WORKSPACE_IDS;
    process.env.SHOWCASE_WORKSPACE_IDS = 'ws-us';
    try {
      for (const v of [100, 100]) addPost('ig', v, '2026-01-01T10:00:00Z');
      addPost('ig', 3_000, new Date(Date.now() - 86_400_000).toISOString());
      addPost('ig-them', 9_000, new Date(Date.now() - 86_400_000).toISOString(), { owner: 'them' });
      const res = await GET();
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
      const body = (await res.json()) as { reels: Array<{ handle: string }> };
      expect(body.reels.map((r) => r.handle)).toEqual(['alicemoger']);
    } finally {
      if (prev === undefined) delete process.env.SHOWCASE_WORKSPACE_IDS;
      else process.env.SHOWCASE_WORKSPACE_IDS = prev;
    }
  });
});
