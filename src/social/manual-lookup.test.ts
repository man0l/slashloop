// Manual posts (SLA-1789): links route to their own platform, and the lookup
// finds a hand-made post on the account — by link shortcode, or by caption and
// time (Instagram's automatic share to Threads), or by YouTube title — so its
// views reach the chart.
// Real store + migrations in an in-memory SQLite; only the platform listing is stubbed.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { postShortcode, providerForUrl, routeLinks } from './links.js';
import { lookupInterval, matchRecentPost, socialManualLookupTick } from './manual-lookup.js';
import { socialMetricsTick } from './metrics.js';
import { metaTime } from './metrics-util.js';
import { InstagramProvider } from './providers/instagram.js';
import { ThreadsProvider } from './providers/threads.js';
import { YouTubeProvider } from './providers/youtube.js';
import type { RecentPost } from './types.js';

const NOW = 1_800_000_000;
const MIN = 60;
const H = 3600;
const CAPTION = 'Three habits that fixed my skin in 30 days #skincare';
let db: Database;

const migrations = ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql',
  '0029_social_insights_status.sql', '0031_social_post_metrics_daily.sql', '0032_social_default_board.sql', '0039_social_post_deleted_and_suggestions.sql'];

function addIntegration(id: string, provider: string) {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
     VALUES (?, 'o', ?, ?, 'me', 'me', 'tok', 'tok', ?, 0, 0, 0, 0)`,
    [id, provider, id, NOW + 30 * 24 * H],
  );
}

function addManual(id: string, integrationId: string, provider: string, publishDate: number, releaseUrl: string | null = null, content = CAPTION) {
  db.run(
    `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, release_url, attempts, created_at, updated_at)
     VALUES (?, 'g', 'o', ?, ?, 'MANUAL', ?, ?, ?, 0, 0, 0)`,
    [id, integrationId, provider, publishDate, content, releaseUrl],
  );
}

const row = (id: string) =>
  db.query('SELECT state, release_id, release_url, published_at, metrics_next_at, metrics_error FROM social_posts WHERE id = ?').get(id) as {
    state: string; release_id: string | null; release_url: string | null; published_at: number | null; metrics_next_at: number | null; metrics_error: string | null;
  };

const ig = (id: string, code: string, publishedAt: number, text = CAPTION): RecentPost => ({ id, permalink: `https://www.instagram.com/reel/${code}/`, publishedAt, text });
const th = (id: string, code: string, publishedAt: number, text = CAPTION): RecentPost => ({ id, permalink: `https://www.threads.com/@me/post/${code}`, publishedAt, text });
const yt = (id: string, publishedAt: number, title = CAPTION, text = ''): RecentPost => ({ id, permalink: `https://www.youtube.com/watch?v=${id}`, publishedAt, text, title });

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of migrations) db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  addIntegration('ig', 'instagram');
  addIntegration('th', 'threads');
  addIntegration('yt', 'youtube');
});
afterEach(() => db.close());

describe('links', () => {
  test('a link belongs to the platform of its host', () => {
    expect(providerForUrl('https://www.instagram.com/reel/ABC/')).toBe('instagram');
    expect(providerForUrl('https://instagram.com/p/ABC')).toBe('instagram');
    expect(providerForUrl('https://www.threads.net/@a/post/X')).toBe('threads');
    expect(providerForUrl('https://www.threads.com/@a/post/X')).toBe('threads');
    expect(providerForUrl('https://vm.tiktok.com/ZM123/')).toBe('tiktok');
    expect(providerForUrl('https://youtu.be/abc')).toBe('youtube');
    expect(providerForUrl('https://pin.it/abc')).toBe('pinterest');
    expect(providerForUrl('https://notinstagram.com/p/ABC')).toBeNull();
    expect(providerForUrl('not a url')).toBeNull();
  });

  test('shortcodes come from post links on the same platform only', () => {
    expect(postShortcode('instagram', 'https://www.instagram.com/reel/DAbc-12_/?igsh=x')).toBe('DAbc-12_');
    expect(postShortcode('instagram', 'https://www.instagram.com/someone/p/XYZ/')).toBe('XYZ');
    expect(postShortcode('instagram', 'https://www.instagram.com/someone/')).toBeNull();
    expect(postShortcode('threads', 'https://www.threads.net/@a/post/C9x')).toBe('C9x');
    // The Instagram link stored on a Threads row (the SLA-1789 bug) is not a Threads shortcode.
    expect(postShortcode('threads', 'https://www.instagram.com/reel/ABC/')).toBeNull();
    expect(postShortcode('youtube', 'https://www.youtube.com/watch?v=d5MZ2Xbqbrc&t=3')).toBe('d5MZ2Xbqbrc');
    expect(postShortcode('youtube', 'https://youtube.com/shorts/d5MZ2Xbqbrc?si=x')).toBe('d5MZ2Xbqbrc');
    expect(postShortcode('youtube', 'https://youtu.be/d5MZ2Xbqbrc')).toBe('d5MZ2Xbqbrc');
    expect(postShortcode('youtube', 'https://www.youtube.com/@mogging-u4s')).toBeNull();
    expect(postShortcode('tiktok', 'https://www.tiktok.com/@a.b/video/7724345468041301278?_r=1')).toBe('7724345468041301278');
    expect(postShortcode('tiktok', 'https://www.tiktok.com/messages')).toBeNull();
  });

  test('routeLinks sends each link to its own post', () => {
    const posts = [{ id: 'a', provider: 'instagram' as const }, { id: 'b', provider: 'threads' as const }];
    const routed = routeLinks(posts, ['https://www.instagram.com/reel/A/']);
    expect(routed.ok && [...routed.links]).toEqual([['a', 'https://www.instagram.com/reel/A/']]);
    expect(routeLinks(posts, ['ftp://x'])).toMatchObject({ ok: false, error: 'invalid_release_url' });
    expect(routeLinks(posts, ['https://www.tiktok.com/@a/video/1'])).toMatchObject({ ok: false, error: 'release_url_no_match' });
    expect(routeLinks(posts, ['https://www.instagram.com/p/A/', 'https://www.instagram.com/p/B/'])).toMatchObject({ ok: false, error: 'release_url_ambiguous' });
  });

  test("Meta's colon-less offsets parse", () => {
    expect(metaTime('2026-11-30T10:00:00+0000')).toBe(Date.parse('2026-11-30T10:00:00Z') / 1000);
    expect(metaTime(undefined)).toBeNull();
  });
});

describe('matchRecentPost', () => {
  const want = { releaseUrl: null, publishDate: NOW, caption: CAPTION };

  test('a link matches by shortcode, whatever the time or caption', () => {
    const recent = [ig('1', 'AAA', NOW - 90 * 24 * H, 'other'), ig('2', 'BBB', NOW)];
    expect(matchRecentPost('instagram', recent, { ...want, releaseUrl: 'https://www.instagram.com/reel/AAA/' }, new Set())?.id).toBe('1');
    expect(matchRecentPost('instagram', recent, { ...want, releaseUrl: 'https://www.instagram.com/reel/ZZZ/' }, new Set())).toBeNull();
  });

  test('no link: caption prefix inside the time window, closest first', () => {
    const recent = [
      th('far', 'F', NOW + 5 * 24 * H),
      th('near', 'N', NOW + 2 * MIN, `${CAPTION}\n\nhttps://l.instagram.com/x`),
      th('early', 'E', NOW - 3 * H),
      th('other', 'O', NOW + MIN, 'Something else entirely, not ours'),
    ];
    expect(matchRecentPost('threads', recent, want, new Set())?.id).toBe('near');
    expect(matchRecentPost('threads', recent, want, new Set(['near']))?.id).toBe('early');
    // A caption too short to tell posts apart never matches by caption alone.
    expect(matchRecentPost('threads', [th('x', 'X', NOW, 'gm')], { ...want, caption: 'gm!' }, new Set())?.id).toBe('x');
    expect(matchRecentPost('threads', [th('x', 'X', NOW + 20 * H, 'gm friends')], { ...want, caption: 'gm' }, new Set())).toBeNull();
  });

  test('no caption match (title retyped on upload, SLA-1940): the only free post near the planned time', () => {
    const retyped = (id: string, at: number) => yt(id, at, 'In this town, every time someone says your name, you get $1');
    const plan = { ...want, caption: 'In this town, your name pays $1… mine is Discriminant 💸 #roblox #shorts' };
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN)], plan, new Set())?.id).toBe('v');
    // Not near enough, or more than one candidate: no guess.
    expect(matchRecentPost('youtube', [retyped('v', NOW + 13 * H)], plan, new Set())).toBeNull();
    expect(matchRecentPost('youtube', [retyped('v', NOW - 3 * H)], plan, new Set())).toBeNull();
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN), retyped('w', NOW + 2 * H)], plan, new Set())).toBeNull();
    // A held post is no candidate, so the other one is the only one.
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN), retyped('w', NOW + 2 * H)], plan, new Set(['w']))?.id).toBe('v');
    // Another pending MANUAL row planned near it, or whose caption matches it, could own it: no guess.
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN)], plan, new Set(), [{ ...want, publishDate: NOW + H }])).toBeNull();
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN)], plan, new Set(), [{ ...want, publishDate: NOW + 20 * H, caption: 'In this town, every time someone says your name' }])).toBeNull();
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN)], plan, new Set(), [{ ...want, publishDate: NOW + 20 * H }])?.id).toBe('v');
    // A link still wins outright: a wrong link never falls back to time.
    expect(matchRecentPost('youtube', [retyped('v', NOW + 7 * MIN)], { ...plan, releaseUrl: 'https://youtu.be/otherVideo1' }, new Set())).toBeNull();
  });

  test('YouTube: matched by video id in any link form, or by title when there is no link', () => {
    const recent = [yt('d5MZ2Xbqbrc', NOW + 3 * MIN), yt('other', NOW, 'Not our video at all, different words')];
    expect(matchRecentPost('youtube', recent, { ...want, releaseUrl: 'https://youtube.com/shorts/d5MZ2Xbqbrc' }, new Set())?.id).toBe('d5MZ2Xbqbrc');
    expect(matchRecentPost('youtube', recent, want, new Set())?.id).toBe('d5MZ2Xbqbrc');
    // A title cut short of the caption still matches; so does the caption pasted as description only.
    expect(matchRecentPost('youtube', [yt('t', NOW, 'Three habits that fixed my skin')], want, new Set())?.id).toBe('t');
    expect(matchRecentPost('youtube', [yt('d', NOW, 'my video', `${CAPTION}\n#shorts`)], want, new Set())?.id).toBe('d');
  });

  test('retry cadence: 2 min for the first hour, then 30 min, then 12 h', () => {
    expect(lookupInterval(0)).toBe(2 * MIN);
    expect(lookupInterval(H)).toBe(30 * MIN);
    expect(lookupInterval(48 * H)).toBe(12 * H);
  });
});

describe('socialManualLookupTick', () => {
  test('finds the reel by link and the auto-shared thread by caption, then syncs their views', async () => {
    addManual('p-ig', 'ig', 'instagram', NOW - 10 * MIN, 'https://www.instagram.com/reel/REEL1/');
    addManual('p-th', 'th', 'threads', NOW - 10 * MIN);
    const igList = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([ig('ig-old', 'OLD', NOW - 9 * 24 * H), ig('ig-1', 'REEL1', NOW - 9 * MIN)]);
    const thList = spyOn(ThreadsProvider.prototype, 'recentPosts').mockResolvedValue([th('th-1', 'TH1', NOW - 8 * MIN)]);
    try {
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toEqual({ due: 2, found: 2, missing: 0, failed: 0 });
      expect(row('p-ig')).toMatchObject({ state: 'PUBLISHED', release_id: 'ig-1', release_url: 'https://www.instagram.com/reel/REEL1/', published_at: NOW - 9 * MIN, metrics_next_at: NOW });
      expect(row('p-th')).toMatchObject({ state: 'PUBLISHED', release_id: 'th-1', release_url: 'https://www.threads.com/@me/post/TH1', published_at: NOW - 8 * MIN });
    } finally {
      igList.mockRestore();
      thList.mockRestore();
    }

    // Promoted rows are what the metrics sync (and so the stats chart) reads.
    const metrics = spyOn(InstagramProvider.prototype, 'fetchMetrics').mockResolvedValue({ views: 321, likes: 4, comments: 1, insightsStatus: 'ok' });
    const thMetrics = spyOn(ThreadsProvider.prototype, 'fetchMetrics').mockResolvedValue({ views: 55 });
    try {
      expect((await socialMetricsTick({}, { nowSeconds: NOW })).synced).toBe(2);
      expect(db.query('SELECT post_id, views FROM social_post_metrics_daily ORDER BY post_id').all()).toEqual([
        { post_id: 'p-ig', views: 321 },
        { post_id: 'p-th', views: 55 },
      ]);
    } finally {
      metrics.mockRestore();
      thMetrics.mockRestore();
    }
  });

  test('finds a hand-uploaded YouTube Short by its title and syncs its views', async () => {
    addManual('p-yt', 'yt', 'youtube', NOW - 10 * MIN);
    const ytList = spyOn(YouTubeProvider.prototype, 'recentPosts').mockResolvedValue([yt('old', NOW - 5 * 24 * H, 'older short'), yt('d5MZ2Xbqbrc', NOW - 9 * MIN)]);
    const ytMetrics = spyOn(YouTubeProvider.prototype, 'fetchMetrics').mockResolvedValue({ views: 12 });
    try {
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toEqual({ due: 1, found: 1, missing: 0, failed: 0 });
      expect(row('p-yt')).toMatchObject({ state: 'PUBLISHED', release_id: 'd5MZ2Xbqbrc', release_url: 'https://www.youtube.com/watch?v=d5MZ2Xbqbrc', published_at: NOW - 9 * MIN });
      expect((await socialMetricsTick({}, { nowSeconds: NOW })).synced).toBe(1);
      expect(db.query('SELECT post_id, views FROM social_post_metrics_daily').all()).toEqual([{ post_id: 'p-yt', views: 12 }]);
    } finally {
      ytList.mockRestore();
      ytMetrics.mockRestore();
    }
  });

  test('not there yet: retried two minutes later, then found', async () => {
    addManual('p-th', 'th', 'threads', NOW - 1 * MIN);
    const thList = spyOn(ThreadsProvider.prototype, 'recentPosts').mockResolvedValue([]);
    try {
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toMatchObject({ due: 1, missing: 1 });
      expect(row('p-th')).toMatchObject({ state: 'MANUAL', metrics_next_at: NOW + 2 * MIN, metrics_error: 'Not found on Threads yet' });
      // Not due again before then.
      expect((await socialManualLookupTick({}, { nowSeconds: NOW + MIN })).due).toBe(0);

      thList.mockResolvedValue([th('th-late', 'L', NOW + 90)]);
      expect(await socialManualLookupTick({}, { nowSeconds: NOW + 2 * MIN })).toMatchObject({ due: 1, found: 1 });
      expect(row('p-th')).toMatchObject({ state: 'PUBLISHED', release_id: 'th-late' });
    } finally {
      thList.mockRestore();
    }
  });

  test('skips future, too-old and already-identified rows, and never reuses a held id', async () => {
    addManual('future', 'ig', 'instagram', NOW + H);
    addManual('old', 'ig', 'instagram', NOW - 31 * 24 * H);
    addManual('mine', 'ig', 'instagram', NOW - MIN);
    db.run(`INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, release_id, release_url, attempts, created_at, updated_at)
            VALUES ('engine', 'g2', 'o', 'ig', 'instagram', 'PUBLISHED', ?, ?, 'ig-held', 'https://www.instagram.com/reel/H/', 0, 0, 0)`, [NOW - MIN, CAPTION]);
    const igList = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([ig('ig-held', 'H', NOW - MIN)]);
    try {
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toEqual({ due: 1, found: 0, missing: 1, failed: 0 });
      expect(row('mine').state).toBe('MANUAL');
      expect(row('future').metrics_next_at).toBeNull();
    } finally {
      igList.mockRestore();
    }
  });

  test('a disconnected account is not called', async () => {
    db.run("UPDATE social_integrations SET refresh_needed = 1 WHERE id = 'ig'");
    addManual('p', 'ig', 'instagram', NOW - MIN);
    const igList = spyOn(InstagramProvider.prototype, 'recentPosts');
    try {
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toMatchObject({ failed: 1 });
      expect(igList).not.toHaveBeenCalled();
      expect(row('p')).toMatchObject({ metrics_next_at: NOW + 24 * H, metrics_error: 'Account disconnected' });
    } finally {
      igList.mockRestore();
    }
  });
});

describe('YouTubeProvider.recentPosts', () => {
  test('lists the uploads playlist: video id, watch link, publish time, title and description', async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('/channels?')) return Response.json({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UUabc' } } }] });
      return Response.json({
        items: [
          { snippet: { title: 'carter asked for a scan #storytime', description: 'desc', publishedAt: '2026-11-30T16:40:00Z' }, contentDetails: { videoId: 'd5MZ2Xbqbrc', videoPublishedAt: '2026-11-30T16:35:00Z' } },
          { snippet: { title: 'no id' }, contentDetails: {} },
        ],
      });
    }) as never;
    try {
      expect(await new YouTubeProvider().recentPosts({ token: 't', integration: { internalId: 'UCabc', profile: 'me' } })).toEqual([
        { id: 'd5MZ2Xbqbrc', permalink: 'https://www.youtube.com/watch?v=d5MZ2Xbqbrc', publishedAt: Date.parse('2026-11-30T16:35:00Z') / 1000, text: 'desc', title: 'carter asked for a scan #storytime' },
      ]);
      expect(calls[1]).toContain('playlistId=UUabc');
      // Never the 100-unit search.list.
      expect(calls.some((u) => u.includes('/search?'))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('0033 migration', () => {
  test("clears links stored on another platform's manual row, keeps the rest", () => {
    addManual('ig-ok', 'ig', 'instagram', NOW, 'https://www.instagram.com/reel/A/');
    addManual('th-bad', 'th', 'threads', NOW, 'https://www.instagram.com/reel/A/');
    addManual('th-ok', 'th', 'threads', NOW, 'https://www.threads.net/@a/post/B');
    db.run(`INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, release_url, attempts, created_at, updated_at)
            VALUES ('pub', 'g', 'o', 'th', 'threads', 'PUBLISHED', 0, 'x', 'https://www.instagram.com/odd', 0, 0, 0)`);
    db.exec(readFileSync(new URL('../../prisma/d1-migrations/0033_social_manual_links.sql', import.meta.url), 'utf8'));
    const urls = Object.fromEntries((db.query('SELECT id, release_url FROM social_posts').all() as Array<{ id: string; release_url: string | null }>).map((r) => [r.id, r.release_url]));
    expect(urls).toEqual({
      'ig-ok': 'https://www.instagram.com/reel/A/',
      'th-bad': null,
      'th-ok': 'https://www.threads.net/@a/post/B',
      pub: 'https://www.instagram.com/odd',
    });
  });
});
