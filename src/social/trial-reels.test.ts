import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { createPost, groupRows, setTrialReelVisible } from './posting.js';
import { socialProfileSyncTick } from './profile-sync.js';
import { InstagramProvider } from './providers/instagram.js';
import { trialEligibility, trialReelProblem } from './trial-reels.js';
import type { SocialPostRow } from './types.js';

let db: Database;
const migration = (f: string) => db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
const clip = [{ type: 'video', url: 'https://cdn.example.com/clip.mp4' }];

function seed(id: string, provider: string, followers: number | null, accountType: string | null) {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_needed, disabled, created_at, updated_at, followers, account_type)
     VALUES (?, 'o', ?, ?, ?, ?, 'tok', 0, 0, 0, 0, ?, ?)`,
    [id, provider, `int-${id}`, id, id, followers, accountType],
  );
}

const posts = () => db.query('SELECT * FROM social_posts ORDER BY provider').all() as SocialPostRow[];
const settingsOf = (provider: string) => JSON.parse(posts().find((p) => p.provider === provider)!.settings ?? '{}');

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0034_social_profile_sync.sql', '0035_social_profile_sync_misses.sql', '0038_social_trial_reels.sql']) migration(f);
  setActiveClient({} as never, async (statements) =>
    statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]),
  );
});
afterEach(() => db.close());

describe('trial eligibility', () => {
  test('200 followers for Business/Creator, 1,000 for personal, unknown until read', () => {
    expect(trialEligibility({ provider: 'instagram', followers: 200, account_type: 'BUSINESS' }).eligible).toBe(true);
    expect(trialEligibility({ provider: 'instagram', followers: 199, account_type: 'BUSINESS' }).reason).toBe('too_few_followers');
    expect(trialEligibility({ provider: 'instagram', followers: 250, account_type: 'MEDIA_CREATOR' }).eligible).toBe(true);
    expect(trialEligibility({ provider: 'instagram', followers: 999, account_type: 'PERSONAL' }).eligible).toBe(false);
    expect(trialEligibility({ provider: 'instagram', followers: 1000, account_type: 'PERSONAL' }).eligible).toBe(true);
    expect(trialEligibility({ provider: 'instagram', followers: 999, account_type: null }).minFollowers).toBe(1000);
    expect(trialEligibility({ provider: 'instagram', followers: null, account_type: 'BUSINESS' }).reason).toBe('unknown');
    expect(trialEligibility({ provider: 'tiktok', followers: 10_000 }).reason).toBe('not_instagram');
  });

  test('a trial is a single video', () => {
    const ok = { provider: 'instagram', followers: 500, account_type: 'BUSINESS' };
    expect(trialReelProblem(ok, [{ type: 'video' }])).toBeNull();
    expect(trialReelProblem(ok, [{ type: 'image' }])).toMatch(/single video/);
    expect(trialReelProblem(ok, [{ type: 'video' }, { type: 'video' }])).toMatch(/single video/);
  });
});

describe('discovery', () => {
  test('the profile sync stores followers and account type from /me', async () => {
    seed('ig', 'instagram', null, null);
    const spy = spyOn(InstagramProvider.prototype, 'fetchProfile').mockResolvedValue({
      internalId: 'int-ig', name: 'Sloane', profile: 'sloane', followers: 1234, accountType: 'MEDIA_CREATOR',
    });
    try {
      await socialProfileSyncTick({}, { nowSeconds: 1_800_000_000 });
      const row = db.query('SELECT followers, account_type FROM social_integrations WHERE id = ?').get('ig');
      expect(row).toEqual({ followers: 1234, account_type: 'MEDIA_CREATOR' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('createPost with trialReel', () => {
  test('flags the Instagram row only; other platforms are untouched', async () => {
    seed('ig', 'instagram', 300, 'BUSINESS');
    seed('tt', 'tiktok', null, null);
    const result = await createPost('o', async () => ['o'], { integrationIds: ['ig', 'tt'], content: 'hi', media: clip, publishDate: 2_000_000_000, trialReel: true });
    expect(result.ok).toBe(true);
    expect(settingsOf('instagram')).toEqual({ trialReel: true, trialGraduation: 'SS_PERFORMANCE' });
    expect(settingsOf('tiktok')).toEqual({});
    expect(groupRows(posts()).flatMap((g) => g.posts.map((p) => [p.provider, Boolean(p.trialReel)]))).toEqual([['instagram', true], ['tiktok', false]]);
  });

  test('an ineligible Instagram account is skipped with its reason, never posted as a normal Reel', async () => {
    seed('ig', 'instagram', 120, 'BUSINESS');
    seed('tt', 'tiktok', null, null);
    const result = await createPost('o', async () => ['o'], { integrationIds: ['ig', 'tt'], content: 'hi', media: clip, publishDate: 2_000_000_000, trialReel: true });
    expect(result.ok && result.skipped).toEqual([{ provider: 'instagram', message: expect.stringMatching(/200\+ followers.*has 120/) }]);
    expect(posts().map((p) => p.provider)).toEqual(['tiktok']);
  });
});

describe('setTrialReelVisible', () => {
  test('turns trials on for eligible queued Instagram posts, off again, and reports the rest', async () => {
    seed('ig', 'instagram', 300, 'BUSINESS');
    seed('small', 'instagram', 50, 'BUSINESS');
    seed('tt', 'tiktok', null, null);
    const created = await createPost('o', async () => ['o'], {
      integrationIds: ['ig', 'small', 'tt'], content: 'hi', media: clip, publishDate: 2_000_000_000, settings: { ig: { thumbOffsetMs: 2000 } },
    });
    const groupId = created.ok ? created.groupId : '';

    const on = await setTrialReelVisible(['o'], { groupId }, true, 'MANUAL');
    expect(on.ok && on.updated.map((u) => u.profile)).toEqual(['ig']);
    expect(on.ok && on.skipped.map((s) => s.profile)).toEqual(['small']);
    const igRow = posts().find((p) => p.integration_id === 'ig')!;
    expect(JSON.parse(igRow.settings!)).toEqual({ thumbOffsetMs: 2000, trialReel: true, trialGraduation: 'MANUAL' });
    expect(settingsOf('tiktok')).toEqual({});

    const off = await setTrialReelVisible(['o'], { groupId }, false);
    expect(off.ok && off.updated.length).toBe(2);
    expect(JSON.parse(posts().find((p) => p.integration_id === 'ig')!.settings!)).toEqual({ thumbOffsetMs: 2000 });
  });

  test('published and in-flight rows are left alone; other owners\' groups are invisible', async () => {
    seed('ig', 'instagram', 300, 'BUSINESS');
    const created = await createPost('o', async () => ['o'], { integrationIds: ['ig'], content: 'hi', media: clip, publishDate: 2_000_000_000 });
    const groupId = created.ok ? created.groupId : '';
    expect(await setTrialReelVisible(['someone-else'], { groupId }, true)).toEqual({ ok: false, error: 'not_found' });
    db.run("UPDATE social_posts SET state = 'PUBLISHED'");
    const res = await setTrialReelVisible(['o'], { groupId }, true);
    expect(res.ok && res.updated).toEqual([]);
    expect(res.ok && res.skipped[0].message).toBe('already published');
    db.run("UPDATE social_posts SET state = 'PROCESSING'");
    const busy = await setTrialReelVisible(['o'], { groupId }, true);
    expect(busy.ok && busy.processing).toBe(1);
    expect(await setTrialReelVisible(['o'], { groupId }, true, 'SOMETIMES')).toEqual({ ok: false, error: 'invalid_graduation' });
  });
});
