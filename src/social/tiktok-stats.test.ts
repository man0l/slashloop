// TikTok stats: the video.list scope lists the account's videos and reads
// their counters; a draft row (the upload sits in the creator's inbox) takes
// the id of the video posted from it, so its views reach the stats.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialDiscoveryTick } from './discovery.js';
import { isPostGone } from './errors.js';
import { socialMetricsTick } from './metrics.js';
import { TIKTOK_DRAFT_URL, TikTokProvider } from './providers/tiktok.js';
import type { RecentPost, SocialPostRow } from './types.js';

const NOW = 1_800_000_000;
const H = 3600;
const D = 24 * H;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubTikTok(answer: (path: string, body: Record<string, any>, fields: string) => Response) {
  const calls: Array<{ path: string; body: Record<string, any> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
    calls.push({ path: url.pathname, body });
    return answer(url.pathname, body, url.searchParams.get('fields') ?? '');
  }) as typeof fetch;
  return calls;
}

const integration = { internalId: 'open1', profile: 'Sloane' };

describe('TikTok stats', () => {
  test('lists the account videos across pages', async () => {
    const calls = stubTikTok((_path, body) =>
      body.cursor === undefined
        ? Response.json({ data: { videos: [{ id: '7300000000000000001', create_time: NOW - H, share_url: 'https://www.tiktok.com/@sloane/video/7300000000000000001', video_description: 'First' }], cursor: 111, has_more: true } })
        : Response.json({ data: { videos: [{ id: '7300000000000000002', create_time: NOW - D, title: 'Second' }], cursor: 222, has_more: false } }),
    );
    const posts = await new TikTokProvider().recentPosts({ token: 'TOK', integration });
    expect(calls.map((c) => [c.path, c.body])).toEqual([
      ['/v2/video/list/', { max_count: 20 }],
      ['/v2/video/list/', { max_count: 20, cursor: 111 }],
    ]);
    expect(posts).toEqual([
      { id: '7300000000000000001', permalink: 'https://www.tiktok.com/@sloane/video/7300000000000000001', publishedAt: NOW - H, text: 'First' },
      { id: '7300000000000000002', permalink: 'https://www.tiktok.com/@/video/7300000000000000002', publishedAt: NOW - D, text: 'Second' },
    ]);
  });

  test('reads the counters of one video', async () => {
    const calls = stubTikTok(() => Response.json({ data: { videos: [{ id: '7300000000000000001', view_count: 1200, like_count: 80, comment_count: 7, share_count: 3 }] } }));
    const metrics = await new TikTokProvider().fetchMetrics({ token: 'TOK', releaseId: '7300000000000000001', releaseUrl: null, integration });
    expect(calls[0]).toEqual({ path: '/v2/video/query/', body: { filters: { video_ids: ['7300000000000000001'] } } });
    expect(metrics).toEqual({ views: 1200, likes: 80, comments: 7, shares: 3 });
  });

  test('a video TikTok no longer returns is gone', async () => {
    stubTikTok(() => Response.json({ data: { videos: [] } }));
    const err = await new TikTokProvider().fetchMetrics({ token: 'TOK', releaseId: '7300000000000000001', releaseUrl: null, integration }).catch((e) => e);
    expect(isPostGone(err)).toBe(true);
  });

  test('a draft still in the inbox is not looked up', async () => {
    const calls = stubTikTok(() => Response.json({ data: { videos: [] } }));
    expect(await new TikTokProvider().fetchMetrics({ token: 'TOK', releaseId: 'v_inbox_file~v2.123', releaseUrl: TIKTOK_DRAFT_URL, integration })).toEqual({});
    expect(calls).toEqual([]);
  });

  test('an account connected without video.list is told to reconnect', async () => {
    stubTikTok(() => Response.json({ error: { code: 'scope_not_authorized', message: 'scope' } }, { status: 401 }));
    const err = await new TikTokProvider().recentPosts({ token: 'TOK', integration }).catch((e) => e);
    expect(String(err.message)).toContain('reconnect');
  });
});

describe('TikTok drafts in discovery', () => {
  let db: Database;
  const migrations = ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql',
    '0029_social_insights_status.sql', '0031_social_post_metrics_daily.sql', '0032_social_default_board.sql', '0036_social_post_discovery.sql', '0039_social_post_deleted_and_suggestions.sql'];
  const CAPTION = 'The one SAT trick nobody told you about #satprep';
  const posts = () => db.query('SELECT * FROM social_posts ORDER BY publish_date').all() as SocialPostRow[];
  const video = (id: string, publishedAt: number, text = CAPTION): RecentPost => ({ id, permalink: `https://www.tiktok.com/@sloane/video/${id}`, publishedAt, text });

  function addDraft(id: string, sentAt: number, content = CAPTION) {
    db.run(
      `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, published_at, content, settings, release_id, release_url, metrics_next_at, attempts, created_at, updated_at)
       VALUES (?, ?, 'o', 'tt', 'tiktok', 'PUBLISHED', ?, ?, ?, '{}', ?, ?, ?, 0, 0, 0)`,
      [id, `g-${id}`, sentAt, sentAt, content, `v_inbox_file~v2.${id}`, TIKTOK_DRAFT_URL, NOW + D],
    );
  }

  beforeEach(() => {
    db = new Database(':memory:');
    for (const f of migrations) db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
    setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
    db.run(
      `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
       VALUES ('tt', 'o', 'tiktok', 'open1', 'Sloane', 'Sloane', 'tok', 'tok', ?, 0, 0, 0, 0)`,
      [NOW + 30 * D],
    );
  });
  afterEach(() => db.close());

  test('the draft row takes the posted video, then its views sync', async () => {
    addDraft('d1', NOW - 5 * H);
    const list = spyOn(TikTokProvider.prototype, 'recentPosts').mockResolvedValue([video('7300000000000000009', NOW - 3 * H), video('7300000000000000001', NOW - 9 * D, 'Older, posted by hand')]);
    const metrics = spyOn(TikTokProvider.prototype, 'fetchMetrics').mockResolvedValue({ views: 500, likes: 9 });
    try {
      const report = await socialDiscoveryTick({}, { nowSeconds: NOW });
      expect(report).toMatchObject({ matched: 1, imported: 1, failed: 0 });
      const draft = posts().find((p) => p.id === 'd1')!;
      expect(draft).toMatchObject({ release_id: '7300000000000000009', release_url: 'https://www.tiktok.com/@sloane/video/7300000000000000009', published_at: NOW - 3 * H, metrics_next_at: NOW });
      // One row per video: the posted draft is not imported a second time.
      expect(posts().filter((p) => p.release_id === '7300000000000000009')).toHaveLength(1);

      await socialMetricsTick({}, { nowSeconds: NOW });
      expect(posts().find((p) => p.id === 'd1')).toMatchObject({ views: 500, likes: 9 });
    } finally {
      list.mockRestore();
      metrics.mockRestore();
    }
  });

  test('a video posted before the draft was sent is not taken for it', async () => {
    addDraft('d1', NOW - 5 * H);
    const list = spyOn(TikTokProvider.prototype, 'recentPosts').mockResolvedValue([video('7300000000000000001', NOW - 7 * H)]);
    try {
      expect(await socialDiscoveryTick({}, { nowSeconds: NOW })).toMatchObject({ matched: 0 });
      expect(posts().find((p) => p.id === 'd1')).toMatchObject({ release_id: 'v_inbox_file~v2.d1', release_url: TIKTOK_DRAFT_URL });
    } finally {
      list.mockRestore();
    }
  });
});
