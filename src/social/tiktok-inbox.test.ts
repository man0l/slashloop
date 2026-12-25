// TikTok drafts after the upload: the row waits as an inbox draft (MANUAL
// underneath, shown as delivered with the inbox link) and the manual lookup
// swaps in the real video id and link once the creator posts it in TikTok —
// by the publish status, or by caption from the video.list listing.
// Real store + migrations in an in-memory SQLite; only TikTok's HTTP API is stubbed.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialDiscoveryTick } from './discovery.js';
import { socialManualLookupTick } from './manual-lookup.js';
import { socialMetricsTick } from './metrics.js';
import { groupRows } from './posting.js';
import { TikTokProvider } from './providers/tiktok.js';
import * as store from './store.js';
import type { SocialPostRow } from './types.js';

const NOW = 1_800_000_000;
const MIN = 60;
const H = 3600;
const CAPTION = 'Three habits that fixed my skin in 30 days #skincare';
const INBOX = 'https://www.tiktok.com/messages';
// Past Number.MAX_SAFE_INTEGER, like every real TikTok video id.
const VIDEO_ID = '7512345678901234567';
const realFetch = globalThis.fetch;
let db: Database;

const migrations = ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql',
  '0029_social_insights_status.sql', '0031_social_post_metrics_daily.sql', '0032_social_default_board.sql', '0036_social_post_discovery.sql', '0039_social_post_deleted_and_suggestions.sql'];
const migration = (f: string) => readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8');

type Video = { id: string; create_time: number; share_url: string; video_description: string; view_count?: number };
type TikTok = { status?: string; postId?: string; videos?: Video[]; scope?: boolean };

/** TikTok's API: the publish status as raw JSON (the post id is an unquoted
 *  int64) and, when `videos` is set, the video.list endpoints. */
function stubTikTok(state: TikTok) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url.pathname);
    if (url.pathname === '/v2/post/publish/status/fetch/') {
      if (!state.status) return Response.json({ error: { code: 'invalid_publish_id', message: 'unknown publish id' } }, { status: 400 });
      const ids = state.postId ? `,"publicaly_available_post_id":[${state.postId}]` : '';
      return new Response(`{"data":{"status":"${state.status}"${ids}},"error":{"code":"ok"}}`, { headers: { 'content-type': 'application/json' } });
    }
    if (state.videos === undefined) return Response.json({ error: { code: 'scope_not_authorized', message: 'video.list is not granted' } }, { status: 401 });
    if (url.pathname === '/v2/video/list/') return Response.json({ data: { videos: state.videos }, error: { code: 'ok' } });
    if (url.pathname === '/v2/video/query/') {
      const wanted = (JSON.parse(String(init?.body)) as { filters: { video_ids: string[] } }).filters.video_ids;
      return Response.json({ data: { videos: state.videos.filter((v) => wanted.includes(v.id)) }, error: { code: 'ok' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return calls;
}

function addQueued(id: string, publishDate = NOW - 10 * MIN) {
  db.run(
    `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, media, attempts, created_at, updated_at)
     VALUES (?, ?, 'o', 'tt', 'tiktok', 'QUEUE', ?, ?, '[]', 0, 0, 0)`,
    [id, `g-${id}`, publishDate, CAPTION],
  );
}

/** A draft that reached the inbox five minutes ago: its first lookup is due. */
async function addDraft(id: string, publishDate = NOW - 10 * MIN) {
  addQueued(id, publishDate);
  await store.markSentToInbox(id, { publishId: `pub-${id}` }, INBOX, NOW - 5 * MIN);
}

const row = (id: string) => db.query('SELECT * FROM social_posts WHERE id = ?').get(id) as SocialPostRow;
const video = (id: string, at: number, text = CAPTION): Video => ({ id, create_time: at, share_url: `https://www.tiktok.com/@realhandle/video/${id}`, video_description: text, view_count: 42 });
const withList = { tiktok: { clientId: 'k', clientSecret: 's', videoList: true } };

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of migrations) db.exec(migration(f));
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
     VALUES ('tt', 'o', 'tiktok', 'open1', 'Demo User', 'Demo User', 'tok', 'tok', ?, 0, 0, 0, 0)`,
    [NOW + 30 * 24 * H],
  );
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('the upload reaches the inbox', () => {
  test('checkPostStatus reports a draft, not a published post', async () => {
    stubTikTok({ status: 'SEND_TO_USER_INBOX' });
    const check = await new TikTokProvider().checkPostStatus({ token: 't', integration: { internalId: 'open1', profile: 'Demo User' }, pendingData: { publishId: 'pub-1' } } as never);
    expect(check).toEqual({ status: 'inbox', pendingData: { publishId: 'pub-1' }, releaseUrl: INBOX });
  });

  test('the row waits without a platform id and still reads as delivered, with the inbox link', async () => {
    await addDraft('p');
    expect(row('p')).toMatchObject({ state: 'MANUAL', release_id: null, release_url: INBOX, pending_data: '{"publishId":"pub-p"}', published_at: null });
    const [group] = groupRows([row('p')]);
    expect(group!.state).toBe('published');
    expect(group!.posts[0]).toMatchObject({ state: 'PUBLISHED', inboxDraft: true, releaseUrl: INBOX });
  });

  test('rows stored before as PUBLISHED with the inbox link are moved to the waiting shape', () => {
    db.run(
      `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, release_id, release_url, published_at, metrics_next_at, attempts, created_at, updated_at)
       VALUES ('old', 'g', 'o', 'tt', 'tiktok', 'PUBLISHED', ?, ?, 'pub-old', ?, ?, ?, 1, 0, 0),
              ('live', 'g2', 'o', 'tt', 'tiktok', 'PUBLISHED', ?, ?, '99', 'https://www.tiktok.com/@a/video/99', ?, ?, 1, 0, 0)`,
      [NOW, CAPTION, INBOX, NOW, NOW, NOW, CAPTION, NOW, NOW],
    );
    db.exec(migration('0041_tiktok_inbox_drafts.sql'));
    expect(row('old')).toMatchObject({ state: 'MANUAL', release_id: null, release_url: INBOX, pending_data: '{"publishId":"pub-old"}', metrics_next_at: null });
    expect(store.inboxDraft(row('old'))).toEqual({ publishId: 'pub-old' });
    expect(row('live')).toMatchObject({ state: 'PUBLISHED', release_id: '99' });
  });
});

describe('the creator posts the draft', () => {
  test('still in the inbox: the link stays and the listing is not read', async () => {
    await addDraft('p');
    const calls = stubTikTok({ status: 'SEND_TO_USER_INBOX', videos: [video('1', NOW - MIN)] });
    expect(await socialManualLookupTick(withList, { nowSeconds: NOW })).toEqual({ due: 1, found: 0, missing: 1, failed: 0 });
    expect(calls).toEqual(['/v2/post/publish/status/fetch/']);
    expect(row('p')).toMatchObject({ state: 'MANUAL', release_url: INBOX, metrics_next_at: NOW + 2 * MIN });
  });

  test('without video.list: the publish status names the video and the link is rebuilt from it', async () => {
    await addDraft('p');
    stubTikTok({ status: 'PUBLISH_COMPLETE', postId: VIDEO_ID });
    expect(await socialManualLookupTick({}, { nowSeconds: NOW })).toEqual({ due: 1, found: 1, missing: 0, failed: 0 });
    expect(row('p')).toMatchObject({
      state: 'PUBLISHED', release_id: VIDEO_ID, release_url: `https://www.tiktok.com/@Demo%20User/video/${VIDEO_ID}`, published_at: NOW, pending_data: null,
    });
    expect(groupRows([row('p')])[0]!.posts[0]).not.toHaveProperty('inboxDraft');
  });

  test('with video.list: the share link and publish time come from the listing, then the views sync', async () => {
    await addDraft('p');
    stubTikTok({ status: 'PUBLISH_COMPLETE', postId: VIDEO_ID, videos: [video(VIDEO_ID, NOW - 3 * MIN), video('1', NOW - 2 * 24 * H, 'older')] });
    expect((await socialManualLookupTick(withList, { nowSeconds: NOW })).found).toBe(1);
    expect(row('p')).toMatchObject({ state: 'PUBLISHED', release_id: VIDEO_ID, release_url: `https://www.tiktok.com/@realhandle/video/${VIDEO_ID}`, published_at: NOW - 3 * MIN });
    expect((await socialMetricsTick(withList, { nowSeconds: NOW })).synced).toBe(1);
    expect(row('p').views).toBe(42);
  });

  test('a connection made before video.list was granted still gets the link from the status', async () => {
    await addDraft('p');
    stubTikTok({ status: 'PUBLISH_COMPLETE', postId: VIDEO_ID });
    expect((await socialManualLookupTick(withList, { nowSeconds: NOW })).found).toBe(1);
    expect(row('p')).toMatchObject({ state: 'PUBLISHED', release_id: VIDEO_ID });
  });

  test('the status no longer answers: the listing finds the video by caption, never by time alone', async () => {
    await addDraft('p');
    await addDraft('q');
    db.run("UPDATE social_posts SET content = 'A caption the creator retyped in the app' WHERE id = 'q'");
    stubTikTok({ videos: [video(VIDEO_ID, NOW - 3 * MIN)] });
    expect(await socialManualLookupTick(withList, { nowSeconds: NOW })).toEqual({ due: 2, found: 1, missing: 1, failed: 0 });
    expect(row('p')).toMatchObject({ state: 'PUBLISHED', release_id: VIDEO_ID });
    expect(row('q')).toMatchObject({ state: 'MANUAL', release_url: INBOX });
  });

  test('a video discovery imported first is adopted, not duplicated', async () => {
    await addDraft('p');
    db.run("UPDATE social_posts SET content = 'Retyped in the app' WHERE id = 'p'");
    const tiktok: TikTok = { status: 'SEND_TO_USER_INBOX', videos: [video(VIDEO_ID, NOW - 20 * MIN, 'Posted from the app')] };
    stubTikTok(tiktok);
    expect(await socialDiscoveryTick(withList, { nowSeconds: NOW })).toMatchObject({ imported: 1, matched: 0 });
    tiktok.status = 'PUBLISH_COMPLETE';
    tiktok.postId = VIDEO_ID;
    expect((await socialManualLookupTick(withList, { nowSeconds: NOW })).found).toBe(1);
    const rows = db.query("SELECT group_id, state, release_id FROM social_posts WHERE integration_id = 'tt'").all();
    expect(rows).toEqual([{ group_id: 'g-p', state: 'PUBLISHED', release_id: VIDEO_ID }]);
  });
});

describe('video.list', () => {
  test('is only asked for at connect once the app holds it', async () => {
    const scopeOf = async (cfg: typeof withList) => {
      const provider = new TikTokProvider();
      provider.configure(cfg);
      return new URL(await provider.generateAuthUrl(cfg, 'https://x/cb', 's')).searchParams.get('scope');
    };
    expect(await scopeOf({ tiktok: { clientId: 'k', clientSecret: 's', videoList: false } })).toBe('user.info.basic,video.upload');
    expect(await scopeOf(withList)).toBe('user.info.basic,video.upload,video.list');
  });

  test('a video the account no longer has reads as gone', async () => {
    const provider = new TikTokProvider();
    provider.configure(withList);
    stubTikTok({ videos: [] });
    await expect(provider.fetchMetrics!({ token: 't', releaseId: VIDEO_ID, releaseUrl: null, integration: { internalId: 'open1', profile: '' } })).rejects.toThrow('no longer exists');
  });
});
