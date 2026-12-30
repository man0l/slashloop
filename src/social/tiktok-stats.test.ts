// video.list: post stats, the scope request, and videos posted from the app
// (a finished draft, or one uploaded by hand).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialDiscoveryTick } from './discovery.js';
import { isMetricsUnavailable, isPostGone } from './errors.js';
import { socialManualLookupTick } from './manual-lookup.js';
import { markManualVisible } from './posting.js';
import { publicPostId, TikTokProvider } from './providers/tiktok.js';
import type { RecentPost } from './types.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const provider = new TikTokProvider();
const integration = { internalId: 'o1', profile: 'Demo' };
const calls: Array<{ url: URL; body: string }> = [];
function stub(reply: (url: URL) => Response) {
  calls.length = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, body: String(init?.body ?? '') });
    return reply(url);
  }) as typeof fetch;
}
const live = { tiktok: { clientId: 'live', clientSecret: 's' } };

describe('TikTok video.list', () => {
  test('the consent page asks for video.list', async () => {
    const url = new URL(await provider.generateAuthUrl(live, 'https://x/cb', 's'));
    expect(url.searchParams.get('scope')).toBe('user.info.basic,video.upload,video.list');
  });

  test('reads counters, a missing video is gone, a draft or missing scope is unavailable', async () => {
    const read = (releaseId: string) => provider.fetchMetrics({ token: 't', releaseId, releaseUrl: null, integration });
    stub(() => Response.json({ data: { videos: [{ id: '7', view_count: 120, like_count: 9, comment_count: 2, share_count: 1 }] }, error: { code: 'ok' } }));
    expect(await read('7')).toEqual({ views: 120, likes: 9, comments: 2, shares: 1 });
    expect(JSON.parse(calls[0].body)).toEqual({ filters: { video_ids: ['7'] } });
    stub(() => Response.json({ data: { videos: [] } }));
    expect(isPostGone(await read('7').catch((e) => e))).toBe(true);
    expect(isMetricsUnavailable(await read('v_inbox_file~v2.1').catch((e) => e))).toBe(true);
    stub(() => Response.json({ error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope' } }, { status: 401 }));
    expect(isMetricsUnavailable(await read('7').catch((e) => e))).toBe(true);
  });

  test('keeps every digit of an int64 post id', () => {
    expect(publicPostId('{"data":{"publicaly_available_post_id":[7685854606466764062]}}')).toBe('7685854606466764062');
    expect(publicPostId('{"data":{"publicaly_available_post_id":[]}}')).toBeNull();
  });

  describe('posts made by hand', () => {
    const NOW = 1_800_000_000;
    const CAPTION = 'is your SAT score above average at these colleges? find your row #sat';
    const video = (id: string, publishedAt: number, text: string) => ({ id, permalink: `https://www.tiktok.com/@demo/video/${id}`, publishedAt, text });
    let db: Database;
    let listed: RecentPost[] = [];
    let spies: Array<{ mockRestore(): void }> = [];

    function addPost(id: string, state: string, at: number, opts: { content?: string; releaseId?: string; releaseUrl?: string; settings?: string } = {}) {
      db.run(
        `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, published_at, content, settings, release_id, release_url, attempts, created_at, updated_at)
         VALUES (?1, 'g-' || ?1, 'o', 'tt', 'tiktok', ?2, ?3, ?3, ?4, ?5, ?6, ?7, 0, 0, 0)`,
        [id, state, at, opts.content ?? CAPTION, opts.settings ?? '{}', opts.releaseId ?? null, opts.releaseUrl ?? null],
      );
    }
    const addDraft = (id: string, at: number, content?: string) => addPost(id, 'PUBLISHED', at, { content, releaseId: `v_inbox_file~${id}`, releaseUrl: 'https://www.tiktok.com/messages' });
    const links = () => Object.fromEntries((db.query('SELECT id, state, release_url FROM social_posts').all() as Array<{ id: string; state: string; release_url: string | null }>).map((r) => [r.id, `${r.state} ${r.release_url}`]));

    beforeEach(() => {
      db = new Database(':memory:');
      const dir = new URL('../../prisma/d1-migrations/', import.meta.url);
      const wanted = /^(0005|0025|0026|0027|0029|0031|0032|0036|0039)_social/;
      for (const f of readdirSync(dir).filter((n) => wanted.test(n)).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
      setActiveClient({} as never, async (st) => st.map((s) => db.query(s.sql).all(...((s.params ?? []) as never[])) as unknown[]));
      db.run(`INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
              VALUES ('tt', 'o', 'tiktok', 'o1', 'Demo', 'Demo', 'tok', 'r', ?, 0, 0, 0, 0)`, [NOW + 86400]);
      listed = [];
      spies = [
        spyOn(TikTokProvider.prototype, 'recentPosts').mockImplementation(async () => listed),
        // TikTok names a post for a publish id only when that very draft was posted.
        spyOn(TikTokProvider.prototype, 'publishedDraftId').mockImplementation(async (_t, id) => (id === 'v_inbox_file~posted' ? '77' : null)),
      ];
    });
    afterEach(() => {
      for (const s of spies) s.mockRestore();
      db.close();
    });

    test('a posted draft keeps its row instead of getting a twin', async () => {
      addDraft('posted', NOW - 7200, 'x');
      listed = [video('77', NOW - 3600, 'x')];
      expect(await socialDiscoveryTick(live, { nowSeconds: NOW })).toMatchObject({ imported: 0, failed: 0 });
      expect(db.query('SELECT id, release_id, release_url, metrics_next_at FROM social_posts').all()).toEqual([
        { id: 'posted', release_id: '77', release_url: 'https://www.tiktok.com/@demo/video/77', metrics_next_at: NOW },
      ]);
    });

    test('a draft whose video was posted by hand takes the link by caption, replacing the twin and keeping its views', async () => {
      addDraft('draft', NOW - 4 * 3600);
      addPost('twin', 'PUBLISHED', NOW - 3600, { releaseId: '88', releaseUrl: 'https://www.tiktok.com/@demo/video/88', settings: '{"discovered":true}' });
      db.run("INSERT INTO social_post_metrics_daily (post_id, day, views, synced_at) VALUES ('twin', '2027-01-15', 178, ?)", [NOW]);
      listed = [video('88', NOW - 3600, CAPTION)];
      expect(await socialDiscoveryTick(live, { nowSeconds: NOW })).toMatchObject({ imported: 0, failed: 0 });
      expect(links()).toEqual({ draft: 'PUBLISHED https://www.tiktok.com/@demo/video/88' });
      expect(db.query('SELECT post_id, views FROM social_post_metrics_daily').all()).toEqual([{ post_id: 'draft', views: 178 }]);
    });

    test('a draft never takes a different video, one older than it, or one a manual row claims', async () => {
      addDraft('older', NOW - 5 * 3600);
      addDraft('resent', NOW - 3 * 3600);
      addDraft('unposted', NOW - 3 * 3600, 'three desmos cheat codes for the march SAT');
      addDraft('planned', NOW - 3 * 3600, 'it was -7 the whole time, one question before you scroll');
      addPost('manual', 'MANUAL', NOW - 3 * 3600, { content: 'it was -7 the whole time, one question before you scroll' });
      listed = [
        video('1', NOW - 6 * 3600, 'three desmos cheat codes for the march SAT'),
        video('2', NOW - 2 * 3600, CAPTION),
        video('3', NOW - 2 * 3600, 'it was -7 the whole time, one question before you scroll'),
      ];
      await socialDiscoveryTick(live, { nowSeconds: NOW });
      expect(links()).toMatchObject({
        older: 'PUBLISHED https://www.tiktok.com/messages',
        resent: 'PUBLISHED https://www.tiktok.com/@demo/video/2',
        unposted: 'PUBLISHED https://www.tiktok.com/messages',
        planned: 'PUBLISHED https://www.tiktok.com/messages',
        manual: 'PUBLISHED https://www.tiktok.com/@demo/video/3',
      });
    });

    test('a pasted link, app short link included, finds the video whatever its caption and time', async () => {
      stub((url) => new Response(null, { status: 302, headers: { location: url.hostname === 'vm.tiktok.com' ? 'https://www.tiktok.com/@demo/video/7724345468041301278?_r=1' : 'https://www.tiktok.com/' } }));
      addPost('manual', 'MANUAL', NOW - 20 * 3600);
      listed = [video('7724345468041301278', NOW - 90 * 60, 'retyped in the app'), video('9', NOW - 20 * 3600, CAPTION)];
      expect(await markManualVisible(['o'], { postId: 'manual' }, ['https://vm.tiktok.com/ZMabc123/'])).toMatchObject({
        ok: true, linked: [{ postId: 'manual', releaseUrl: 'https://www.tiktok.com/@demo/video/7724345468041301278' }],
      });
      expect(await socialManualLookupTick(live, { nowSeconds: NOW })).toMatchObject({ found: 1 });
      expect(links()).toEqual({ manual: 'PUBLISHED https://www.tiktok.com/@demo/video/7724345468041301278' });
    });

    test('an account connected without video.list is flagged until it can be listed', async () => {
      const status = () => (db.query('SELECT insights_status FROM social_integrations').get() as { insights_status: string | null }).insights_status;
      spies[0].mockRestore();
      stub(() => Response.json({ error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope' } }, { status: 401 }));
      expect(await socialDiscoveryTick(live, { nowSeconds: NOW })).toMatchObject({ failed: 1 });
      expect(status()).toBe('missing_permission');
      stub(() => Response.json({ data: { videos: [] } }));
      expect(await socialDiscoveryTick(live, { nowSeconds: NOW + 1800 })).toMatchObject({ failed: 0 });
      expect(status()).toBe('ok');
    });
  });
});
