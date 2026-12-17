// /api/social/posts never sets a publish date the engine would publish on its
// next tick (SLA-1832): a calendar drag of a queued 03:00 post onto today at
// 16:00 went out at once. The handler runs over the real store + migrations
// in an in-memory SQLite; only the Supabase token check and the team lookup
// are stubbed (and put back in afterAll, see src/lib/fallback-reconcile.test.ts).
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import * as realAuth from '../remote/auth.js';
import * as realVisibility from '../src/social/visibility.js';
import { setActiveClient } from '../src/store.js';
import { PUBLISH_LEAD_SECONDS } from '../src/social/publish-window.js';

const REAL_AUTH = { ...realAuth };
const REAL_VISIBILITY = { ...realVisibility };
mock.module('../remote/auth.js', () => ({ ...REAL_AUTH, verifySupabaseJwt: async () => ({ sub: 'alice', email: null }) }));
mock.module('../src/social/visibility.js', () => ({ ...REAL_VISIBILITY, visibleOwnerIds: async (userId: string) => [userId] }));
afterAll(() => {
  mock.module('../remote/auth.js', () => ({ ...REAL_AUTH }));
  mock.module('../src/social/visibility.js', () => ({ ...REAL_VISIBILITY }));
});

const { PATCH, POST } = await import('./social-posts.js');

const IMG = { type: 'image', url: 'https://cdn.example.com/a.jpg' };
let db: Database;

const nowS = () => Math.floor(Date.now() / 1000);
const req = (method: string, body: unknown, id?: string) =>
  new Request(`https://api.test/api/social/posts${id ? `?id=${id}` : ''}`, {
    method,
    headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const dateOf = (groupId: string) => (db.query('SELECT publish_date FROM social_posts WHERE group_id = ?').get(groupId) as { publish_date: number }).publish_date;

async function queued(publishDate = nowS() + 86_400): Promise<string> {
  const res = await POST(req('POST', { integrationIds: ['tt-a'], content: 'hi', media: [IMG], publishDate }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { groupId: string }).groupId;
}

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0029_social_insights_status.sql', '0032_social_default_board.sql', '0033_social_manual_links.sql', '0036_social_post_discovery.sql', '0039_social_post_deleted_and_suggestions.sql']) {
    db.exec(readFileSync(new URL(`../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
  }
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, refresh_needed, disabled, error, created_at, updated_at)
     VALUES ('tt-a', 'alice', 'tiktok', 'tt-a', 'h', 'n', 'T', 'R', 0, 0, NULL, 0, 0)`,
  );
});
afterEach(() => db.close());

describe('publish window (SLA-1832)', () => {
  test('a reschedule into the past (the calendar drag) is refused and the post keeps its time', async () => {
    const original = nowS() + 11 * 3600;
    const groupId = await queued(original);
    const res = await PATCH(req('PATCH', { publishDate: original - 86_400 }, groupId));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'time_in_past', message: expect.stringContaining('4 minutes') });
    expect(dateOf(groupId)).toBe(original);
  });

  test('a reschedule inside the lead (now + 2 min) is refused; past the lead it lands', async () => {
    const groupId = await queued();
    expect((await PATCH(req('PATCH', { publishDate: nowS() + 120 }, groupId))).status).toBe(400);
    const ok = nowS() + PUBLISH_LEAD_SECONDS + 30;
    const res = await PATCH(req('PATCH', { publishDate: ok }, groupId));
    expect(res.status).toBe(200);
    expect(dateOf(groupId)).toBe(ok);
  });

  test('scheduling a draft and creating a scheduled post are held to the same window', async () => {
    const tooSoon = await POST(req('POST', { integrationIds: ['tt-a'], content: 'hi', media: [IMG], publishDate: nowS() - 60 }));
    expect(tooSoon.status).toBe(400);
    expect(((await tooSoon.json()) as { error: string }).error).toBe('time_in_past');

    const draft = await POST(req('POST', { integrationIds: ['tt-a'], content: 'hi', media: [IMG], draft: true }));
    const { groupId } = (await draft.json()) as { groupId: string };
    expect((await PATCH(req('PATCH', { state: 'QUEUE', publishDate: nowS() }, groupId))).status).toBe(400);
    expect((db.query('SELECT state FROM social_posts WHERE group_id = ?').get(groupId) as { state: string }).state).toBe('DRAFT');
  });

  test('a manual post may still log a time already past (it never auto-publishes)', async () => {
    const res = await POST(req('POST', { integrationIds: ['tt-a'], content: 'hi', media: [IMG], publishDate: nowS() - 3600, manual: true }));
    expect(res.status).toBe(201);
  });
});

describe('back to draft (SLA-1953, the iPhone app swipe)', () => {
  const stateOf = (groupId: string) => (db.query('SELECT state FROM social_posts WHERE group_id = ?').get(groupId) as { state: string }).state;

  test('a scheduled group goes back to draft, keeps its time, and schedules again', async () => {
    const at = nowS() + 86_400;
    const groupId = await queued(at);
    const res = await PATCH(req('PATCH', { state: 'DRAFT' }, groupId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ drafted: 1 });
    expect(stateOf(groupId)).toBe('DRAFT');
    expect(dateOf(groupId)).toBe(at);

    expect((await PATCH(req('PATCH', { state: 'QUEUE', publishDate: at }, groupId))).status).toBe(200);
    expect(stateOf(groupId)).toBe('QUEUE');
  });

  test('a group that is publishing right now is left alone', async () => {
    const groupId = await queued();
    db.run("UPDATE social_posts SET state = 'PROCESSING' WHERE group_id = ?", [groupId]);
    expect((await PATCH(req('PATCH', { state: 'DRAFT' }, groupId))).status).toBe(409);
    expect(stateOf(groupId)).toBe('PROCESSING');
  });

  test('published posts and unknown groups are not drafted', async () => {
    const groupId = await queued();
    db.run("UPDATE social_posts SET state = 'PUBLISHED' WHERE group_id = ?", [groupId]);
    expect((await PATCH(req('PATCH', { state: 'DRAFT' }, groupId))).status).toBe(404);
    expect(stateOf(groupId)).toBe('PUBLISHED');
    expect((await PATCH(req('PATCH', { state: 'DRAFT' }, 'no-such-group'))).status).toBe(404);
  });
});
