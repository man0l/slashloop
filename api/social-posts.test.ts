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

const { GET, PATCH, POST } = await import('./social-posts.js');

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

describe('manual → auto and the accounts of a post (SLA-1956)', () => {
  type Row = { id: string; integration_id: string; state: string; publish_date: number; content: string; suggestion: string | null };
  const rowsOf = (groupId: string) => db.query('SELECT * FROM social_posts WHERE group_id = ? ORDER BY integration_id').all(groupId) as Row[];
  const addAccount = (id: string, refreshNeeded = 0) =>
    db.run(
      `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, refresh_needed, disabled, error, created_at, updated_at)
       VALUES (?, 'alice', 'tiktok', ?, 'h2', 'n2', 'T', 'R', ?, 0, NULL, 0, 0)`,
      [id, id, refreshNeeded],
    );
  async function create(body: Record<string, unknown>): Promise<string> {
    const res = await POST(req('POST', { integrationIds: ['tt-a'], content: 'hi', media: [IMG], ...body }));
    expect(res.status).toBe(201);
    return ((await res.json()) as { groupId: string }).groupId;
  }

  test('a manual post goes back to the auto-poster at the new time, its suggestion dropped', async () => {
    const groupId = await create({ manual: true, publishDate: nowS() - 3600 });
    db.run("UPDATE social_posts SET suggestion = '{\"candidate\":null}' WHERE group_id = ?", [groupId]);
    const at = nowS() + 86_400;
    const res = await PATCH(req('PATCH', { state: 'QUEUE', publishDate: at }, groupId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ scheduled: 1, publishDate: at, skipped: [] });
    expect(rowsOf(groupId).map((r) => [r.state, r.publish_date, r.suggestion])).toEqual([['QUEUE', at, null]]);
  });

  test('going auto is held to the publish window; a posted (linked) manual post stays manual', async () => {
    const groupId = await create({ manual: true, publishDate: nowS() - 3600 });
    expect((await PATCH(req('PATCH', { state: 'QUEUE', publishDate: nowS() + 60 }, groupId))).status).toBe(400);
    expect(rowsOf(groupId)[0]!.state).toBe('MANUAL');

    db.run("UPDATE social_posts SET release_url = 'https://www.tiktok.com/@h/video/1' WHERE group_id = ?", [groupId]);
    const res = await PATCH(req('PATCH', { state: 'QUEUE', publishDate: nowS() + 86_400 }, groupId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { scheduled: number }).scheduled).toBe(0);
    expect(rowsOf(groupId)[0]!.state).toBe('MANUAL');
  });

  test('an account that needs a reconnect cannot go auto: 422 and the post stays manual', async () => {
    addAccount('tt-stale', 1);
    const groupId = await create({ integrationIds: ['tt-stale'], manual: true, publishDate: nowS() + 3600 });
    const res = await PATCH(req('PATCH', { state: 'QUEUE', publishDate: nowS() + 86_400 }, groupId));
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_for_provider');
    expect(rowsOf(groupId)[0]!.state).toBe('MANUAL');
  });

  test('ticking another account adds a row in the group mode; unticking removes one', async () => {
    addAccount('tt-b');
    const at = nowS() + 86_400;
    for (const [body, state] of [
      [{ publishDate: at }, 'QUEUE'],
      [{ publishDate: at, manual: true }, 'MANUAL'],
      [{ draft: true }, 'DRAFT'],
    ] as const) {
      const groupId = await create(body);
      const res = await PATCH(req('PATCH', { integrationIds: ['tt-a', 'tt-b'] }, groupId));
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { added: Array<{ integrationId: string }>; removed: number };
      expect(payload.added.map((a) => a.integrationId)).toEqual(['tt-b']);
      expect(rowsOf(groupId).map((r) => [r.integration_id, r.state, r.content])).toEqual([
        ['tt-a', state, 'hi'],
        ['tt-b', state, 'hi'],
      ]);

      const swap = await PATCH(req('PATCH', { integrationIds: ['tt-b'] }, groupId));
      expect(((await swap.json()) as { removed: number }).removed).toBe(1);
      expect(rowsOf(groupId).map((r) => r.integration_id)).toEqual(['tt-b']);
    }
  });

  test('a posted account cannot be unticked, nor every account, nor added while publishing', async () => {
    addAccount('tt-b');
    const groupId = await create({ publishDate: nowS() + 86_400 });
    expect((await PATCH(req('PATCH', { integrationIds: [] }, groupId))).status).toBe(400);

    db.run("UPDATE social_posts SET state = 'PROCESSING' WHERE group_id = ?", [groupId]);
    expect((await PATCH(req('PATCH', { integrationIds: ['tt-a', 'tt-b'] }, groupId))).status).toBe(409);

    db.run("UPDATE social_posts SET state = 'PUBLISHED' WHERE group_id = ?", [groupId]);
    const res = await PATCH(req('PATCH', { integrationIds: ['tt-b'] }, groupId));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('posted');
    expect(rowsOf(groupId).map((r) => r.integration_id)).toEqual(['tt-a']);
  });

  test('an account added to a queued post due too soon is refused (it would publish at once)', async () => {
    addAccount('tt-b');
    const groupId = await create({ publishDate: nowS() + 86_400 });
    db.run('UPDATE social_posts SET publish_date = ? WHERE group_id = ?', [nowS() + 30, groupId]);
    const res = await PATCH(req('PATCH', { integrationIds: ['tt-a', 'tt-b'] }, groupId));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('time_in_past');
    expect(rowsOf(groupId)).toHaveLength(1);
  });
});

describe('lanes in the calendar feed (the iPhone app picks which to see and be reminded of)', () => {
  type Feed = { groups: Array<{ groupId: string; state: string; posts: Array<{ account: { id: string } }> }>; lanes?: Array<{ lane: string | null; accounts: Array<{ id: string; mine: boolean }> }> };
  const at = nowS() + 86_400;
  const feed = async (query = ''): Promise<Feed> => {
    const res = await GET(new Request(`https://api.test/api/social/posts?from=${at - 60}&to=${at + 60}${query}`, { headers: { Authorization: 'Bearer t' } }));
    expect(res.status).toBe(200);
    return (await res.json()) as Feed;
  };
  const shown = (f: Feed) => f.groups.map((g) => [g.groupId, g.posts.map((p) => p.account.id)]);
  let both: string;
  let sloane: string;

  beforeEach(async () => {
    for (const [id, lane] of [['calm', 'calmexam'], ['sloane', 'sloane'], ['spare', 'molly']] as const) {
      db.run(
        `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, refresh_needed, disabled, error, tags, created_at, updated_at)
         VALUES (?, 'alice', 'tiktok', ?, ?, 'n', 'T', 'R', 0, 0, NULL, ?, 0, 0)`,
        [id, id, id, JSON.stringify([`lane:${lane}`])],
      );
    }
    const manual = async (integrationIds: string[]) => {
      const res = await POST(req('POST', { integrationIds, content: 'hi', media: [IMG], publishDate: at, manual: true }));
      return ((await res.json()) as { groupId: string }).groupId;
    };
    both = await manual(['calm', 'tt-a']);
    sloane = await manual(['sloane']);
    // Sloane was connected by another invited login, which this caller doesn't see.
    db.run("UPDATE social_integrations SET owner_id = 'someone-else' WHERE id = 'sloane'");
  });

  test('without lane the feed is whole and carries no lanes (what older apps and the web get)', async () => {
    const all = await feed();
    expect(all.groups.map((g) => g.groupId).sort()).toEqual([both, sloane].sort());
    expect(all.lanes).toBeUndefined();
  });

  test('each picked lane shows, whoever connected its account; other accounts drop out', async () => {
    expect(shown(await feed('&lane=sloane'))).toEqual([[sloane, ['sloane']]]);
    expect(shown(await feed('&lane=calmexam'))).toEqual([[both, ['calm']]]);
    expect((await feed('&lane=calmexam&lane=sloane')).groups).toHaveLength(2);
    expect(shown(await feed('&lane='))).toEqual([[both, ['tt-a']]]);
    expect(shown(await feed('&lane=gone'))).toEqual([]);
  });

  test('a group\'s state follows the lane it is narrowed to', async () => {
    db.run("UPDATE social_posts SET state = 'ERROR' WHERE integration_id = 'tt-a'");
    expect((await feed()).groups.find((g) => g.groupId === both)!.state).toBe('error');
    expect((await feed('&lane=calmexam')).groups[0]!.state).toBe('posted_manually');
  });

  test('include=lanes lists every lane there is to pick, also while narrowed', async () => {
    const { lanes } = await feed('&include=lanes&lane=calmexam');
    expect(lanes!.map((l) => [l.lane, l.accounts.map((a) => [a.id, a.mine])])).toEqual([
      ['calmexam', [['calm', true]]],
      ['molly', [['spare', true]]],
      ['sloane', [['sloane', false]]],
      [null, [['tt-a', true]]],
    ]);
  });
});
