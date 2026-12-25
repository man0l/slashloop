// video.list: post stats, the Sandbox-only consent, and drafts posted from the app.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialDiscoveryTick } from './discovery.js';
import { isMetricsUnavailable, isPostGone } from './errors.js';
import { publicPostId, TikTokProvider } from './providers/tiktok.js';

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
const live = { tiktok: { clientId: 'live', clientSecret: 's' }, tiktokSandbox: { clientId: 'sbx', clientSecret: 't' } };
const sandbox = { ...live, tiktok: { ...live.tiktokSandbox, sandbox: true } };

describe('TikTok video.list', () => {
  test('only the Sandbox connect asks for video.list', async () => {
    const scope = async (cfg: typeof live) => new URL(await provider.generateAuthUrl(cfg, 'https://x/cb', 's')).searchParams.get('scope');
    expect(await scope(live)).toBe('user.info.basic,video.upload');
    expect(await scope(sandbox)).toBe('user.info.basic,video.upload,video.list');
  });

  test('a Sandbox account is refreshed with the Sandbox client, others with the live one', async () => {
    stub((url) => Response.json(url.pathname.endsWith('/token/') ? { access_token: 'a', refresh_token: 'r', open_id: 'o' } : { data: { user: { open_id: 'o' } } }));
    const { refreshToken } = await provider.authenticate(sandbox, 'code', 'https://x/cb', 's');
    expect(refreshToken).toBe('sandbox:r');
    expect((await provider.refreshToken(live, refreshToken!)).refreshToken).toBe('sandbox:r');
    const sent = new URLSearchParams(calls[2].body);
    expect([sent.get('client_key'), sent.get('refresh_token')]).toEqual(['sbx', 'r']);
    expect((await provider.refreshToken(live, 'plain')).refreshToken).toBe('r');
    expect(new URLSearchParams(calls[4].body).get('client_key')).toBe('live');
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

  test('a posted draft keeps its row instead of getting a twin', async () => {
    const NOW = 1_800_000_000;
    const db = new Database(':memory:');
    const dir = new URL('../../prisma/d1-migrations/', import.meta.url);
    const wanted = /^(0005|0025|0026|0027|0029|0031|0032|0036|0039)_social/;
    for (const f of readdirSync(dir).filter((n) => wanted.test(n)).sort()) db.exec(readFileSync(new URL(f, dir), 'utf8'));
    setActiveClient({} as never, async (st) => st.map((s) => db.query(s.sql).all(...((s.params ?? []) as never[])) as unknown[]));
    db.run(`INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
            VALUES ('tt', 'o', 'tiktok', 'o1', 'Demo', 'Demo', 'tok', 'r', ?, 0, 0, 0, 0)`, [NOW + 86400]);
    db.run(`INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, published_at, content, settings, release_id, attempts, created_at, updated_at)
            VALUES ('d', 'g', 'o', 'tt', 'tiktok', 'PUBLISHED', ?1, ?1, 'x', '{}', 'v_inbox_file~v2.1', 0, 0, 0)`, [NOW - 7200]);
    const list = spyOn(TikTokProvider.prototype, 'recentPosts').mockResolvedValue([{ id: '77', permalink: 'https://www.tiktok.com/@demo/video/77', publishedAt: NOW - 3600, text: 'x' }]);
    const draft = spyOn(TikTokProvider.prototype, 'publishedDraftId').mockResolvedValue('77');
    try {
      expect(await socialDiscoveryTick(live, { nowSeconds: NOW })).toMatchObject({ imported: 0, failed: 0 });
      expect(db.query('SELECT id, release_id, release_url, metrics_next_at FROM social_posts').all()).toEqual([
        { id: 'd', release_id: '77', release_url: 'https://www.tiktok.com/@demo/video/77', metrics_next_at: NOW },
      ]);
    } finally {
      list.mockRestore();
      draft.mockRestore();
      db.close();
    }
  });
});
