import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialRefreshScan } from './engine.js';
import { socialProfileSyncTick } from './profile-sync.js';
import { TransientProviderError } from './errors.js';
import { PROFILE_SYNC_SECONDS } from './store.js';
import { InstagramProvider } from './providers/instagram.js';
import { FacebookProvider } from './providers/facebook.js';
import { YouTubeProvider } from './providers/youtube.js';
import type { SocialIntegrationRow } from './types.js';

const NOW = 1_800_000_000;
const SUBREQUEST = 'Too many subrequests by single Worker invocation.';
let db: Database;

function seed(id: string, provider: string, internalId: string, profile: string, expiresAt: number | null) {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, picture, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at)
     VALUES (?, 'o', ?, ?, ?, ?, 'https://old/pic.jpg', 'tok', 'r', ?, 0, 0, 0, 0)`,
    [id, provider, internalId, profile, `${profile} name`, expiresAt],
  );
}

function row(id: string): SocialIntegrationRow {
  return db.query('SELECT * FROM social_integrations WHERE id = ?').get(id) as never;
}

beforeEach(() => {
  db = new Database(':memory:');
  // The real migrations, so the test also proves the SQL applies.
  db.exec(readFileSync(new URL('../../prisma/d1-migrations/0005_social_scheduler.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../prisma/d1-migrations/0034_social_profile_sync.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../prisma/d1-migrations/0035_social_profile_sync_misses.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../prisma/d1-migrations/0038_social_trial_reels.sql', import.meta.url), 'utf8'));
  setActiveClient({} as never, async (statements) =>
    statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]),
  );
});
afterEach(() => db.close());

describe('a token refresh stores the account it re-read', () => {
  test('a renamed YouTube channel is relabelled by the refresh scan', async () => {
    seed('yt', 'youtube', 'UC1', 'oldhandle', NOW + 60);
    const spy = spyOn(YouTubeProvider.prototype, 'refreshToken').mockResolvedValue({
      accessToken: 'new', refreshToken: 'r', expiresIn: 3600, internalId: 'UC1', name: 'Maxxer Spoon', profile: 'maxxerspoon', picture: 'https://new/pic.jpg',
    });
    try {
      await socialRefreshScan({}, { nowSeconds: NOW });
      const r = row('yt');
      expect(r.token).toBe('new');
      expect([r.profile, r.name, r.picture]).toEqual(['maxxerspoon', 'Maxxer Spoon', 'https://new/pic.jpg']);
      expect(r.profile_synced_at).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('a /me fallback (the platform id as handle) keeps the stored label', async () => {
    seed('yt', 'youtube', 'UC1', 'oldhandle', NOW + 60);
    const spy = spyOn(YouTubeProvider.prototype, 'refreshToken').mockResolvedValue({
      accessToken: 'new', expiresIn: 3600, internalId: 'UC1', name: 'YouTube channel', profile: 'UC1',
    });
    try {
      await socialRefreshScan({}, { nowSeconds: NOW });
      const r = row('yt');
      expect(r.token).toBe('new');
      expect([r.profile, r.name, r.picture]).toEqual(['oldhandle', 'oldhandle name', 'https://old/pic.jpg']);
    } finally {
      spy.mockRestore();
    }
  });

  test('a token that resolves to another account does not relabel this one', async () => {
    seed('yt', 'youtube', 'UC1', 'oldhandle', NOW + 60);
    const spy = spyOn(YouTubeProvider.prototype, 'refreshToken').mockResolvedValue({
      accessToken: 'new', expiresIn: 3600, internalId: 'UC2', name: 'Someone else', profile: 'someoneelse',
    });
    try {
      await socialRefreshScan({}, { nowSeconds: NOW });
      expect(row('yt').profile).toBe('oldhandle');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('socialProfileSyncTick', () => {
  test('relabels a renamed Instagram account between token refreshes, then waits the interval', async () => {
    seed('ig', 'instagram', '178', 'oldhandle', NOW + 50 * 24 * 3600);
    const spy = spyOn(InstagramProvider.prototype, 'fetchProfile').mockResolvedValue({
      internalId: '178', name: 'Maxxer Spoon', profile: 'maxxerspoon', picture: 'https://new/pic.jpg',
    });
    try {
      const report = await socialProfileSyncTick({}, { nowSeconds: NOW });
      expect(report).toEqual({ due: 1, synced: 1, renamed: 1, failed: 0 });
      expect(spy).toHaveBeenCalledWith({}, 'tok');
      const r = row('ig');
      expect([r.profile, r.name, r.picture, r.profile_synced_at]).toEqual(['maxxerspoon', 'Maxxer Spoon', 'https://new/pic.jpg', NOW]);

      expect((await socialProfileSyncTick({}, { nowSeconds: NOW + PROFILE_SYNC_SECONDS - 1 })).due).toBe(0);
      expect((await socialProfileSyncTick({}, { nowSeconds: NOW + PROFILE_SYNC_SECONDS + 1 })).due).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('skips flagged, disabled and about-to-expire accounts', async () => {
    seed('flagged', 'instagram', '1', 'a', null);
    seed('off', 'instagram', '2', 'b', null);
    seed('expiring', 'youtube', '3', 'c', NOW + 30);
    db.run(`UPDATE social_integrations SET refresh_needed = 1 WHERE id = 'flagged'`);
    db.run(`UPDATE social_integrations SET disabled = 1 WHERE id = 'off'`);
    expect((await socialProfileSyncTick({}, { nowSeconds: NOW })).due).toBe(0);
  });

  test('a failed read never flags the account and retries next interval', async () => {
    seed('ig', 'instagram', '178', 'oldhandle', null);
    const spy = spyOn(InstagramProvider.prototype, 'fetchProfile').mockRejectedValue(new Error('Invalid OAuth access token'));
    try {
      const report = await socialProfileSyncTick({}, { nowSeconds: NOW });
      expect(report.failed).toBe(1);
      const r = row('ig');
      expect([r.refresh_needed, r.error, r.profile, r.profile_synced_at]).toEqual([0, null, 'oldhandle', NOW]);
    } finally {
      spy.mockRestore();
    }
  });

  test('a subrequest-cap failure stops the tick and leaves the row due', async () => {
    seed('ig1', 'instagram', '1', 'a', null);
    seed('ig2', 'instagram', '2', 'b', null);
    const spy = spyOn(InstagramProvider.prototype, 'fetchProfile').mockRejectedValue(new TransientProviderError(SUBREQUEST));
    try {
      await socialProfileSyncTick({}, { nowSeconds: NOW });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(row('ig1').profile_synced_at).toBeNull();
      expect((await socialProfileSyncTick({}, { nowSeconds: NOW })).due).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('no usable profile backs off daily then weekly, warns once, and recovers', async () => {
    seed('fb', 'facebook', '178', 'oldhandle', null);
    const fetchProfile = spyOn(InstagramProvider.prototype, 'fetchProfile');
    const fb = spyOn(FacebookProvider.prototype, 'fetchProfile').mockResolvedValue({ internalId: '178', name: 'Page', profile: '178' });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const info = spyOn(console, 'info').mockImplementation(() => {});
    const dueAt = (t: number) => socialProfileSyncTick({}, { nowSeconds: t }).then((r) => r.due);
    try {
      expect(await dueAt(NOW)).toBe(1);
      expect(row('fb').profile_sync_misses).toBe(1);
      expect(await dueAt(NOW + PROFILE_SYNC_SECONDS + 1)).toBe(0);
      expect(await dueAt(NOW + 24 * 3600 + 1)).toBe(1);
      expect(row('fb').profile_sync_misses).toBe(2);
      expect(await dueAt(NOW + 24 * 3600 + 1 + 6 * 24 * 3600)).toBe(0);
      expect(await dueAt(NOW + 24 * 3600 + 1 + 7 * 24 * 3600 + 1)).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(2);
      expect(row('fb').profile).toBe('oldhandle');

      fb.mockResolvedValue({ internalId: '178', name: 'Real Page', profile: 'realpage' });
      await socialProfileSyncTick({}, { nowSeconds: NOW + 40 * 24 * 3600 });
      expect(row('fb')).toMatchObject({ profile: 'realpage', profile_sync_misses: 0 });
    } finally {
      fetchProfile.mockRestore();
      fb.mockRestore();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  test('a profile for another account is stamped but not stored, so it does not stay due', async () => {
    seed('ig', 'instagram', '178', 'oldhandle', null);
    const spy = spyOn(InstagramProvider.prototype, 'fetchProfile').mockResolvedValue({ internalId: '999', name: 'X', profile: 'x' });
    try {
      const report = await socialProfileSyncTick({}, { nowSeconds: NOW });
      expect(report.failed).toBe(1);
      expect([row('ig').profile, row('ig').profile_synced_at]).toEqual(['oldhandle', NOW + 24 * 3600 - PROFILE_SYNC_SECONDS]);
    } finally {
      spy.mockRestore();
    }
  });
});
