// Own-post discovery (SLA-1899): a post made on a connected account outside
// Slashloop (no row at all — e.g. a reel posted straight on sloane.satprep) is
// imported as a tracked PUBLISHED row, so its views reach the stats; a MANUAL
// row matching it keeps or adopts it instead of a twin.
// Real store + migrations in an in-memory SQLite; only the platform listing is stubbed.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { DISCOVERY_GRACE, DISCOVERY_INTERVAL, socialDiscoveryTick } from './discovery.js';
import { socialManualLookupTick } from './manual-lookup.js';
import { socialMetricsTick } from './metrics.js';
import { groupRows } from './posting.js';
import { InstagramProvider } from './providers/instagram.js';
import { YouTubeProvider } from './providers/youtube.js';
import * as store from './store.js';
import type { RecentPost, SocialPostRow } from './types.js';

const NOW = 1_800_000_000;
const MIN = 60;
const H = 3600;
const D = 24 * H;
const CAPTION = 'The one SAT trick nobody told you about #satprep';
let db: Database;

const migrations = ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql',
  '0029_social_insights_status.sql', '0031_social_post_metrics_daily.sql', '0032_social_default_board.sql', '0036_social_post_discovery.sql', '0039_social_post_deleted_and_suggestions.sql'];

function addIntegration(id: string, provider = 'instagram') {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
     VALUES (?, 'o', ?, ?, 'sloane.satprep', 'Sloane', 'tok', 'tok', ?, 0, 0, 0, 0)`,
    [id, provider, id, NOW + 30 * D],
  );
}

function addPost(id: string, state: string, publishDate: number, opts: { releaseId?: string; group?: string; content?: string; owner?: string } = {}) {
  db.run(
    `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, release_id, attempts, created_at, updated_at)
     VALUES (?, ?, ?, 'ig', 'instagram', ?, ?, ?, '{}', ?, 0, 0, 0)`,
    [id, opts.group ?? `g-${id}`, opts.owner ?? 'o', state, publishDate, opts.content ?? CAPTION, opts.releaseId ?? null],
  );
}

const ig = (id: string, publishedAt: number, text = CAPTION): RecentPost => ({ id, permalink: `https://www.instagram.com/reel/${id.toUpperCase()}/`, publishedAt, text });
const posts = () => db.query('SELECT * FROM social_posts ORDER BY publish_date').all() as SocialPostRow[];
const byRelease = (releaseId: string) => db.query('SELECT * FROM social_posts WHERE release_id = ?').get(releaseId) as SocialPostRow | null;
const account = () => db.query("SELECT discovery_cursor, discovery_next_at FROM social_integrations WHERE id = 'ig'").get() as { discovery_cursor: number | null; discovery_next_at: number | null };

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of migrations) db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  addIntegration('ig');
});
afterEach(() => db.close());

describe('socialDiscoveryTick', () => {
  test('imports a post made outside Slashloop as a tracked PUBLISHED row, then syncs its views', async () => {
    addPost('engine', 'PUBLISHED', NOW - 2 * D, { releaseId: 'ig-engine' });
    const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([
      ig('ig-young', NOW - 2 * MIN), // may still be mid-publish by the engine: next run
      ig('ig-hand', NOW - 3 * H),
      ig('ig-engine', NOW - 2 * D), // already a Slashloop row
      ig('ig-ancient', NOW - 40 * D), // before the backfill window
    ]);
    try {
      expect(await socialDiscoveryTick({}, { nowSeconds: NOW })).toEqual({ due: 1, imported: 1, matched: 0, suggested: 0, failed: 0 });
    } finally {
      list.mockRestore();
    }
    expect(byRelease('ig-hand')).toMatchObject({
      state: 'PUBLISHED', owner_id: 'o', integration_id: 'ig', provider: 'instagram', content: CAPTION, settings: '{"discovered":true}', media: '[]',
      release_url: 'https://www.instagram.com/reel/IG-HAND/', publish_date: NOW - 3 * H, published_at: NOW - 3 * H, metrics_next_at: NOW,
    });
    expect(posts().filter((p) => p.release_id === 'ig-engine')).toHaveLength(1);
    expect(byRelease('ig-young')).toBeNull();
    expect(byRelease('ig-ancient')).toBeNull();
    expect(account()).toEqual({ discovery_cursor: NOW - DISCOVERY_GRACE, discovery_next_at: NOW + DISCOVERY_INTERVAL });

    // Not listed again before its interval.
    expect((await socialDiscoveryTick({}, { nowSeconds: NOW + MIN })).due).toBe(0);

    // The imported row is what the metrics sync (and so the stats chart) reads.
    const metrics = spyOn(InstagramProvider.prototype, 'fetchMetrics').mockResolvedValue({ views: 840, likes: 31, insightsStatus: 'ok' });
    try {
      expect((await socialMetricsTick({}, { nowSeconds: NOW })).synced).toBe(1);
      expect(byRelease('ig-hand')?.views).toBe(840);
    } finally {
      metrics.mockRestore();
    }

    // The calendar marks the group as discovered.
    const [group] = groupRows([byRelease('ig-hand')!]);
    expect(group).toMatchObject({ state: 'published', discovered: true });
  });

  test('next run: picks up the post that was too young, never brings back a deleted import', async () => {
    const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([ig('ig-young', NOW - 2 * MIN), ig('ig-hand', NOW - 3 * H)]);
    try {
      await socialDiscoveryTick({}, { nowSeconds: NOW });
      db.run("DELETE FROM social_posts WHERE release_id = 'ig-hand'");
      const later = NOW + DISCOVERY_INTERVAL;
      expect(await socialDiscoveryTick({}, { nowSeconds: later })).toEqual({ due: 1, imported: 1, matched: 0, suggested: 0, failed: 0 });
      expect(byRelease('ig-young')?.state).toBe('PUBLISHED');
      expect(byRelease('ig-hand')).toBeNull();
      expect(account().discovery_cursor).toBe(later - DISCOVERY_GRACE);
    } finally {
      list.mockRestore();
    }
  });

  test('a pending MANUAL row gets its post instead of an import', async () => {
    addPost('manual', 'MANUAL', NOW - 4 * H);
    const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([ig('ig-hand', NOW - 3 * H), ig('ig-other', NOW - 5 * H, 'a different reel entirely, new words')]);
    try {
      expect(await socialDiscoveryTick({}, { nowSeconds: NOW })).toEqual({ due: 1, imported: 1, matched: 1, suggested: 0, failed: 0 });
    } finally {
      list.mockRestore();
    }
    expect(byRelease('ig-hand')).toMatchObject({ id: 'manual', state: 'PUBLISHED', settings: '{}' });
    expect(byRelease('ig-other')?.settings).toBe('{"discovered":true}');
    expect(posts()).toHaveLength(2);
  });

  test('a MANUAL row logged after the import adopts it: one row, in its group, metrics history kept', async () => {
    const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue([ig('ig-hand', NOW - 3 * H)]);
    try {
      await socialDiscoveryTick({}, { nowSeconds: NOW });
      const imported = byRelease('ig-hand')!;
      db.run("INSERT INTO social_post_metrics_daily (post_id, day, views, synced_at) VALUES (?, '2027-01-15', 500, ?)", [imported.id, NOW]);

      // The user logs the post afterwards — on a teammate's group, with the shortcode link.
      addPost('manual', 'MANUAL', NOW - 3 * H, { group: 'g-plan', owner: 'teammate' });
      db.run("UPDATE social_posts SET release_url = 'https://www.instagram.com/reel/IG-HAND/', settings = '{\"lane\":\"calmexam\"}' WHERE id = 'manual'");
      expect(await socialManualLookupTick({}, { nowSeconds: NOW + MIN })).toEqual({ due: 1, found: 1, missing: 0, failed: 0 });

      expect(posts()).toHaveLength(1);
      expect(byRelease('ig-hand')).toMatchObject({ id: imported.id, group_id: 'g-plan', owner_id: 'teammate', state: 'PUBLISHED', settings: '{"lane":"calmexam"}' });
      expect(db.query('SELECT post_id, views FROM social_post_metrics_daily').all()).toEqual([{ post_id: imported.id, views: 500 }]);
      const [group] = groupRows(posts());
      expect(group.discovered).toBeUndefined();
    } finally {
      list.mockRestore();
    }
  });

  test('SLA-1940: a YouTube Short uploaded with a retyped title is adopted by its MANUAL row, not left as a twin', async () => {
    addIntegration('yt', 'youtube');
    db.run("UPDATE social_integrations SET disabled = 1 WHERE id = 'ig'");
    db.run(
      `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, attempts, created_at, updated_at)
       VALUES ('manual', 'g-plan', 'o', 'yt', 'youtube', 'MANUAL', ?, ?, '{}', 0, 0, 0)`,
      [NOW - H, 'In this town, your name pays $1… mine is Discriminant 💸 #roblox #inthistown #shorts'],
    );
    const short = { id: 'iUI8SEWvrPg', permalink: 'https://www.youtube.com/watch?v=iUI8SEWvrPg', publishedAt: NOW - H + 7 * MIN, text: '', title: 'In this town, every time someone says your name, you get $1… my name is Discriminant 💸📚' };
    const list = spyOn(YouTubeProvider.prototype, 'recentPosts').mockResolvedValue([short]);
    try {
      expect(await socialDiscoveryTick({}, { nowSeconds: NOW })).toMatchObject({ imported: 0, matched: 1 });
      expect(db.query("SELECT id, group_id, state, release_id FROM social_posts WHERE integration_id = 'yt'").all()).toEqual([
        { id: 'manual', group_id: 'g-plan', state: 'PUBLISHED', release_id: 'iUI8SEWvrPg' },
      ]);

      // Already imported before this fix (the production twin): the lookup adopts it.
      db.run("DELETE FROM social_posts WHERE integration_id = 'yt'");
      db.run(
        `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, release_id, attempts, created_at, updated_at)
         VALUES ('twin', 'g-twin', 'o', 'yt', 'youtube', 'PUBLISHED', ?, ?, '{"discovered":true}', 'iUI8SEWvrPg', 0, 0, 0)`,
        [short.publishedAt, short.title],
      );
      db.run(
        `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, attempts, created_at, updated_at)
         VALUES ('manual', 'g-plan', 'o', 'yt', 'youtube', 'MANUAL', ?, 'In this town, your name pays $1… mine is Discriminant', '{}', 0, 0, 0)`,
        [NOW - H],
      );
      expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toMatchObject({ found: 1 });
      expect(db.query("SELECT id, group_id, state, release_id FROM social_posts WHERE integration_id = 'yt'").all()).toEqual([
        { id: 'twin', group_id: 'g-plan', state: 'PUBLISHED', release_id: 'iUI8SEWvrPg' },
      ]);
    } finally {
      list.mockRestore();
    }
  });

  test('adoption leaves the MANUAL row alone when the import was deleted meanwhile', async () => {
    addPost('manual', 'MANUAL', NOW, { group: 'g-plan' });
    await store.adoptDiscovered('manual', 'gone', NOW);
    expect(posts().map((p) => p.id)).toEqual(['manual']);
  });

  test('a failed listing keeps the cursor and retries next interval; a disconnected account is not listed', async () => {
    addIntegration('ig-off');
    db.run("UPDATE social_integrations SET refresh_needed = 1 WHERE id = 'ig-off'");
    const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockRejectedValue(new Error('graph down'));
    try {
      expect(await socialDiscoveryTick({}, { nowSeconds: NOW })).toEqual({ due: 1, imported: 0, matched: 0, suggested: 0, failed: 1 });
      expect(list).toHaveBeenCalledTimes(1);
      expect(account()).toEqual({ discovery_cursor: null, discovery_next_at: NOW + DISCOVERY_INTERVAL });
    } finally {
      list.mockRestore();
    }
  });
});
