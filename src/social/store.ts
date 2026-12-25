// Raw-SQL data access for the social scheduler. Deliberately outside Prisma:
// the tables (prisma/d1-migrations/0005_social_scheduler.sql) are
// Workers-only, and the engine needs targeted state-machine statements
// (UPDATE … WHERE state = 'QUEUE' claims) that map better to raw SQL than to
// an ORM. Every statement goes through rawBatch() — atomic per call.

import { rawBatch, type RawStatement } from '../store.js';
import { METRIC_KEYS } from './types.js';
import type { AccountProfile, MetricKey, PostRetention, ProviderId, SocialIntegrationRow, SocialPostRow, SocialRotationRow } from './types.js';

function rows<T>(result: unknown[][]): T[] {
  return (result[0] ?? []) as T[];
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// ── integrations ────────────────────────────────────────────────────────────

export async function listIntegrations(ownerId: string): Promise<SocialIntegrationRow[]> {
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: 'SELECT * FROM social_integrations WHERE owner_id = ?1 AND refresh_needed = 0 ORDER BY provider, created_at',
        params: [ownerId],
      },
    ]),
  );
}

export async function listAllIntegrationsForOwner(ownerId: string): Promise<SocialIntegrationRow[]> {
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: 'SELECT * FROM social_integrations WHERE owner_id = ?1 ORDER BY provider, created_at',
        params: [ownerId],
      },
    ]),
  );
}

export async function getIntegration(id: string): Promise<SocialIntegrationRow | undefined> {
  return rows<SocialIntegrationRow>(
    await rawBatch([{ sql: 'SELECT * FROM social_integrations WHERE id = ?1', params: [id] }]),
  )[0];
}

export async function findIntegrationByInternalId(ownerId: string, provider: string, internalId: string): Promise<SocialIntegrationRow | undefined> {
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: 'SELECT * FROM social_integrations WHERE owner_id = ?1 AND provider = ?2 AND internal_id = ?3',
        params: [ownerId, provider, internalId],
      },
    ]),
  )[0];
}

export async function upsertIntegration(input: {
  id: string;
  ownerId: string;
  provider: ProviderId;
  internalId: string;
  profile: string;
  name: string;
  picture?: string;
  token: string;
  refreshToken?: string;
  expiresAt?: number;
  followers?: number;
  accountType?: string;
}): Promise<void> {
  const now = nowSeconds();
  await rawBatch([
    {
      sql: `INSERT INTO social_integrations
              (id, owner_id, provider, internal_id, profile, name, picture, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at,
               followers, account_type)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 0, ?11, ?11, ?12, ?13)
            ON CONFLICT (owner_id, provider, internal_id) DO UPDATE SET
              token = excluded.token,
              refresh_token = COALESCE(excluded.refresh_token, social_integrations.refresh_token),
              token_expires_at = excluded.token_expires_at,
              profile = excluded.profile,
              name = excluded.name,
              picture = excluded.picture,
              followers = COALESCE(excluded.followers, social_integrations.followers),
              account_type = COALESCE(excluded.account_type, social_integrations.account_type),
              refresh_needed = 0,
              disabled = 0,
              error = NULL,
              updated_at = excluded.updated_at`,
      params: [
        input.id,
        input.ownerId,
        input.provider,
        input.internalId,
        input.profile,
        input.name,
        input.picture ?? null,
        input.token,
        input.refreshToken ?? null,
        input.expiresAt ?? null,
        now,
        input.followers ?? null,
        input.accountType ?? null,
      ],
    },
  ]);
}

/** `account` is who the refreshed token belongs to (every provider re-reads
 *  /me on refresh) — stored too, so a renamed handle shows up (SLA-1816). */
export async function updateIntegrationTokens(
  id: string,
  token: string,
  refreshToken: string | undefined,
  expiresAt: number | undefined,
  account?: AccountProfile,
): Promise<void> {
  const now = nowSeconds();
  const statements: RawStatement[] = [
    {
      sql: `UPDATE social_integrations
            SET token = ?2, refresh_token = COALESCE(?3, refresh_token), token_expires_at = ?4, refresh_needed = 0, error = NULL, updated_at = ?5
            WHERE id = ?1`,
      params: [id, token, refreshToken ?? null, expiresAt ?? null, now],
    },
  ];
  const profile = account && profileStatement(id, account, now);
  if (profile) statements.push(profile);
  await rawBatch(statements);
}

/** Store a freshly read handle/name/avatar (when usable — see profileStatement)
 *  and stamp the row synced either way. */
export async function updateIntegrationProfile(id: string, account: AccountProfile, now = nowSeconds()): Promise<void> {
  const profile = profileStatement(id, account, now);
  await rawBatch([syncedStatement(id, now), ...(profile ? [profile] : [])]);
}

/** Profile reads that return nothing usable back off: daily after the first, weekly after that.
 *  Returns the new consecutive-miss count. The next sync is pushed out by stamping
 *  profile_synced_at into the future (due = stamp < now - PROFILE_SYNC_SECONDS). */
export const PROFILE_BACKOFF_SECONDS = [24 * 3600, 7 * 24 * 3600];

export async function markProfileUnusable(id: string, misses: number, now = nowSeconds()): Promise<number> {
  const next = misses + 1;
  const delay = PROFILE_BACKOFF_SECONDS[Math.min(next, PROFILE_BACKOFF_SECONDS.length) - 1];
  await rawBatch([
    {
      sql: 'UPDATE social_integrations SET profile_synced_at = ?2, profile_sync_misses = ?3 WHERE id = ?1',
      params: [id, now + delay - PROFILE_SYNC_SECONDS, next],
    },
  ]);
  return next;
}

/** The profile read failed — still stamp it, so the sync moves on and retries next interval. */
export async function markProfileSynced(id: string, now = nowSeconds()): Promise<void> {
  await rawBatch([syncedStatement(id, now)]);
}

function syncedStatement(id: string, now: number): RawStatement {
  return { sql: 'UPDATE social_integrations SET profile_synced_at = ?2 WHERE id = ?1', params: [id, now] };
}

/** Every provider falls back to the platform id as the handle (and a generic
 *  name) when /me returns no profile — that says nothing about a rename, so it
 *  never overwrites what is stored. internal_id must match: a token that now
 *  resolves to another account must not relabel this one. */
export function usableProfile(account: AccountProfile): boolean {
  return Boolean(account.internalId && account.profile && account.profile !== account.internalId);
}

function profileStatement(id: string, account: AccountProfile, now: number): RawStatement | undefined {
  if (!usableProfile(account)) return undefined;
  return {
    sql: `UPDATE social_integrations
          SET profile = ?3, name = ?4, picture = COALESCE(?5, picture), profile_synced_at = ?6, profile_sync_misses = 0,
              followers = COALESCE(?7, followers), account_type = COALESCE(?8, account_type)
          WHERE id = ?1 AND internal_id = ?2`,
    params: [id, account.internalId, account.profile, account.name, account.picture ?? null, now, account.followers ?? null, account.accountType ?? null],
  };
}

/** How often a healthy account's handle/name/avatar is re-read (profile-sync.ts). */
export const PROFILE_SYNC_SECONDS = 6 * 3600;

/** Accounts whose profile is due a re-read: never synced first, then oldest.
 *  Skips tokens about to expire — the refresh scan renews those, and that
 *  refresh stores the profile itself. */
export async function integrationsDueForProfileSync(limit: number, now = nowSeconds()): Promise<SocialIntegrationRow[]> {
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_integrations
              WHERE refresh_needed = 0 AND disabled = 0
                AND COALESCE(profile_synced_at, 0) < ?1 - ${PROFILE_SYNC_SECONDS}
                AND (token_expires_at IS NULL OR token_expires_at > ?1 + 60)
              ORDER BY COALESCE(profile_synced_at, 0)
              LIMIT ?2`,
        params: [now, limit],
      },
    ]),
  );
}

export async function markIntegrationRefreshNeeded(id: string, error: string): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_integrations SET refresh_needed = 1, error = ?2, updated_at = ?3 WHERE id = ?1',
      params: [id, error, nowSeconds()],
    },
  ]);
}

export async function setIntegrationDisabled(id: string, disabled: boolean): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_integrations SET disabled = ?2, updated_at = ?3 WHERE id = ?1',
      params: [id, disabled ? 1 : 0, nowSeconds()],
    },
  ]);
}

/** Replace an account's tags (empty = NULL). Ownership is checked by the caller. */
export async function setIntegrationTags(id: string, tags: string[]): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_integrations SET tags = ?2, updated_at = ?3 WHERE id = ?1',
      params: [id, tags.length ? JSON.stringify(tags) : null, nowSeconds()],
    },
  ]);
}

/** Set (or clear with null) the Pinterest board used when a post names none. Ownership is checked by the caller. */
export async function setIntegrationDefaultBoard(id: string, boardId: string | null): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_integrations SET default_board_id = ?2, updated_at = ?3 WHERE id = ?1',
      params: [id, boardId, nowSeconds()],
    },
  ]);
}

// ── rotations ───────────────────────────────────────────────────────────────

export async function getRotation(ownerId: string, name: string): Promise<SocialRotationRow | undefined> {
  return rows<SocialRotationRow>(
    await rawBatch([{ sql: 'SELECT * FROM social_rotations WHERE owner_id = ?1 AND name = ?2', params: [ownerId, name] }]),
  )[0];
}

/** Upsert keyed on (owner, name); returns true when the row was newly created. */
export async function upsertRotation(input: {
  ownerId: string;
  name: string;
  lanes: string[];
  anchorMonday: string;
  periodDays: number;
  timezone: string;
}): Promise<boolean> {
  const existed = Boolean(await getRotation(input.ownerId, input.name));
  const now = nowSeconds();
  await rawBatch([
    {
      sql: `INSERT INTO social_rotations (id, owner_id, name, lanes, anchor_monday, period_days, timezone, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
            ON CONFLICT (owner_id, name) DO UPDATE SET
              lanes = excluded.lanes,
              anchor_monday = excluded.anchor_monday,
              period_days = excluded.period_days,
              timezone = excluded.timezone,
              updated_at = excluded.updated_at`,
      params: [crypto.randomUUID(), input.ownerId, input.name, JSON.stringify(input.lanes), input.anchorMonday, input.periodDays, input.timezone, now],
    },
  ]);
  return !existed;
}

export async function deleteIntegration(id: string, ownerId: string): Promise<void> {
  await rawBatch([
    { sql: 'DELETE FROM social_posts WHERE integration_id = ?1 AND owner_id = ?2', params: [id, ownerId] },
    { sql: 'DELETE FROM social_integrations WHERE id = ?1 AND owner_id = ?2', params: [id, ownerId] },
  ]);
}

/** How long before expiry the scan refreshes a token. Short-lived tokens
 *  (YouTube 1h, TikTok 24h) get a short lead so they are not re-refreshed on
 *  every cron tick; long-lived ones (Instagram/Threads ~60d) keep 2 days.
 *  The publish path independently refreshes anything within 10 minutes. */
export const REFRESH_LEAD_SECONDS: Record<string, number> = { youtube: 15 * 60, tiktok: 60 * 60 };
export const DEFAULT_REFRESH_LEAD_SECONDS = 2 * 24 * 3600;

export function refreshLeadSeconds(provider: string): number {
  return REFRESH_LEAD_SECONDS[provider] ?? DEFAULT_REFRESH_LEAD_SECONDS;
}

/** Token refresh scan: inside the provider's refresh lead (or already
 *  expired), still healthy, and actually refreshable. Bounded — runs on the
 *  cron tick, not a sweep. */
export async function integrationsDueForRefresh(limit = 25, now = nowSeconds()): Promise<SocialIntegrationRow[]> {
  const shortLived = Object.keys(REFRESH_LEAD_SECONDS);
  const cases = shortLived.map((_, i) => `WHEN ?${i + 3} THEN ?${i + 3 + shortLived.length}`).join(' ');
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_integrations
              WHERE refresh_needed = 0 AND disabled = 0 AND refresh_token IS NOT NULL AND token_expires_at IS NOT NULL
                AND token_expires_at < ?1 + ${DEFAULT_REFRESH_LEAD_SECONDS}
                AND token_expires_at < ?1 + CASE provider ${cases} ELSE ${DEFAULT_REFRESH_LEAD_SECONDS} END
              LIMIT ?2`,
        params: [now, limit, ...shortLived, ...shortLived.map(refreshLeadSeconds)],
      },
    ]),
  );
}

// ── posts ───────────────────────────────────────────────────────────────────

export interface CreatePostInput {
  id: string;
  groupId: string;
  ownerId: string;
  integration: SocialIntegrationRow;
  publishDate: number;
  content: string;
  settings: Record<string, unknown>;
  media: Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }>;
  /** 'DRAFT' rows carry publishDate 0 until scheduled; 'SCRUB' rows wait for
   *  the engine's metadata-scrub phase before the QUEUE claim picks them;
   *  'MANUAL' rows are never claimed (the user posts them). */
  state?: 'QUEUE' | 'DRAFT' | 'SCRUB' | 'MANUAL';
}

export async function createPostGroup(inputs: CreatePostInput[]): Promise<void> {
  if (!inputs.length) return;
  const now = nowSeconds();
  const state = inputs[0]?.state ?? 'QUEUE';
  const statements: RawStatement[] = inputs.map((input) => ({
    sql: `INSERT INTO social_posts
            (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, media, attempts, created_at, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?11)`,
    params: [
      input.id,
      input.groupId,
      input.ownerId,
      input.integration.id,
      input.integration.provider,
      state,
      input.publishDate,
      input.content,
      JSON.stringify(input.settings),
      JSON.stringify(input.media),
      now,
    ],
  }));
  await rawBatch(statements);
}

// Calendar reads carry the account each row publishes to, so the drawer can
// say which profile a post went out on (LEFT JOIN: a disconnected account
// deletes its posts, but a race must not drop the row).
const WITH_ACCOUNT = `SELECT p.*, i.name AS account_name, i.profile AS account_profile, i.picture AS account_picture, i.tags AS account_tags
              FROM social_posts p LEFT JOIN social_integrations i ON i.id = p.integration_id`;

/** One user submission's rows (all platforms), newest first. */
export async function listPostsInRange(ownerId: string, from: number, to: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `${WITH_ACCOUNT}
              WHERE p.owner_id = ?1 AND p.publish_date >= ?2 AND p.publish_date <= ?3
              ORDER BY p.publish_date ASC, p.group_id ASC`,
        params: [ownerId, from, to],
      },
    ]),
  );
}

/** Every draft group (dated or not), newest first — the calendar's drafts
 *  strip. Undated drafts carry publish_date 0 and never appear in ranges. */
export async function listDrafts(ownerId: string, limit = 50): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `${WITH_ACCOUNT} WHERE p.owner_id = ?1 AND p.state = 'DRAFT'
              ORDER BY p.updated_at DESC LIMIT ?2`,
        params: [ownerId, limit],
      },
    ]),
  );
}

/** Posts waiting for (or mid) metadata scrub, oldest first. */
export async function scrubPosts(limit: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: "SELECT * FROM social_posts WHERE state = 'SCRUB' ORDER BY updated_at ASC LIMIT ?1",
        params: [limit],
      },
    ]),
  );
}

/** Scrub complete: persist the re-captured media and release the post to
 *  the normal QUEUE claim. */
export async function finishScrub(id: string, media: Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }>): Promise<void> {
  await rawBatch([
    {
      sql: `UPDATE social_posts SET media = ?2, state = 'QUEUE', pending_data = NULL, updated_at = ?3 WHERE id = ?1`,
      params: [id, JSON.stringify(media), nowSeconds()],
    },
  ]);
}

/** Swap in the scrubbed media (URLs replaced, scrub flags cleared). */
export async function replacePostMedia(id: string, media: Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }>): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_posts SET media = ?2, updated_at = ?3 WHERE id = ?1',
      params: [id, JSON.stringify(media), nowSeconds()],
    },
  ]);
}

export async function getPost(id: string): Promise<SocialPostRow | undefined> {
  return rows<SocialPostRow>(await rawBatch([{ sql: 'SELECT * FROM social_posts WHERE id = ?1', params: [id] }]))[0];
}

/** Rows of one group (or one post when `postId`) for an owner, any state. */
export async function listGroupRows(ownerId: string, target: { groupId?: string; postId?: string }): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      target.postId
        ? { sql: 'SELECT * FROM social_posts WHERE id = ?1 AND owner_id = ?2', params: [target.postId, ownerId] }
        : { sql: 'SELECT * FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 ORDER BY id', params: [target.groupId ?? '', ownerId] },
    ]),
  );
}

/** Reschedule a whole group. A group with any PROCESSING row is left entirely
 *  untouched (409 upstream): that row is mid-upload and moving it would desync
 *  the engine, and a partial move would hand the retry a half-moved group.
 *  ERROR rows are requeued (ERROR → QUEUE, error cleared) so the move retries them.
 *  DRAFT groups reschedule too (they keep their DRAFT state until explicitly scheduled),
 *  and so do MANUAL ones (a date the user plans to post by hand).
 *  The result is READ BACK in a second round trip after the write commits —
 *  never inferred from SELECT changes(), which is connection-scoped and can
 *  report a previous request's count. `mismatched` > 0 means rows that should
 *  have moved still carry another publish_date. */
export async function rescheduleGroup(ownerId: string, groupId: string, publishDate: number): Promise<GroupWriteResult & { rescheduled: number }> {
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    {
      // An ERROR row goes back to QUEUE: the engine only claims QUEUE rows, so a
      // moved row left in ERROR would never be tried again.
      sql: `UPDATE social_posts SET publish_date = ?3, updated_at = ?4,
              error = CASE WHEN state = 'ERROR' THEN NULL ELSE error END,
              attempts = CASE WHEN state = 'ERROR' THEN 0 ELSE attempts END,
              state = CASE WHEN state = 'ERROR' THEN 'QUEUE' ELSE state END
            WHERE group_id = ?1 AND owner_id = ?2 AND state IN ('QUEUE', 'ERROR', 'DRAFT', 'MANUAL')
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
      params: [groupId, ownerId, publishDate, nowSeconds()],
    },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  if (processing > 0) return { rescheduled: 0, processing, mismatched: 0, publishDates: [] };
  const stored = await readGroupDates(ownerId, groupId);
  const movable = stored.filter((r) => r.state === 'QUEUE' || r.state === 'ERROR' || r.state === 'DRAFT' || r.state === 'MANUAL');
  const rescheduled = movable.filter((r) => r.publish_date === publishDate).length;
  return { rescheduled, processing, mismatched: movable.length - rescheduled, publishDates: uniqueDates(movable) };
}

export interface GroupWriteResult {
  processing: number;
  /** Rows that should have been written but read back unchanged. */
  mismatched: number;
  /** Distinct publish_date values stored for the affected rows after the write. */
  publishDates: number[];
}

async function readGroupDates(ownerId: string, groupId: string): Promise<Array<{ state: string; publish_date: number }>> {
  return rows<{ state: string; publish_date: number }>(
    await rawBatch([
      { sql: 'SELECT state, publish_date FROM social_posts WHERE group_id = ?1 AND owner_id = ?2', params: [groupId, ownerId] },
    ]),
  ).map((r) => ({ state: r.state, publish_date: Number(r.publish_date) }));
}

async function rawGroupRows(ownerId: string, groupId: string): Promise<Array<{ id: string; state: string; publish_date: number }>> {
  return rows<{ id: string; state: string; publish_date: number }>(
    await rawBatch([{ sql: 'SELECT id, state, publish_date FROM social_posts WHERE group_id = ?1 AND owner_id = ?2', params: [groupId, ownerId] }]),
  ).map((r) => ({ id: r.id, state: r.state, publish_date: Number(r.publish_date) }));
}

function uniqueDates(list: Array<{ publish_date: number }>): number[] {
  return [...new Set(list.map((r) => r.publish_date))].sort((a, b) => a - b);
}

/** Rewrite one not-yet-published post's settings (the Trial Reel toggle,
 *  posting.setTrialReelVisible). Returns false when the row is PROCESSING,
 *  published or gone — nothing was written. */
export async function updatePostSettings(ownerId: string, id: string, settings: Record<string, unknown>): Promise<boolean> {
  const results = await rawBatch([
    {
      sql: `UPDATE social_posts SET settings = ?3, updated_at = ?4
            WHERE id = ?1 AND owner_id = ?2 AND state IN ('QUEUE', 'ERROR', 'DRAFT', 'SCRUB')`,
      params: [id, ownerId, JSON.stringify(settings), nowSeconds()],
    },
    { sql: 'SELECT settings FROM social_posts WHERE id = ?1 AND owner_id = ?2', params: [id, ownerId] },
  ]);
  const stored = (results[1]?.[0] as { settings?: string | null } | undefined)?.settings;
  return stored === JSON.stringify(settings);
}

/** Update a draft/queued group's caption and media. PROCESSING/PUBLISHED
 *  groups are rejected upstream with 409 — only not-yet-published rows. */
export async function updateGroupContent(
  ownerId: string,
  groupId: string,
  content: string,
  media: Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }>,
): Promise<{ updated: number; processing: number }> {
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    {
      sql: `UPDATE social_posts SET content = ?3, media = ?4, updated_at = ?5
            WHERE group_id = ?1 AND owner_id = ?2 AND state IN ('QUEUE', 'ERROR', 'DRAFT', 'MANUAL')`,
      params: [groupId, ownerId, content, JSON.stringify(media), nowSeconds()],
    },
    { sql: 'SELECT changes() AS n', params: [] },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  const updated = Number((results[2]?.[0] as { n?: number } | undefined)?.n ?? 0);
  return { updated, processing };
}

/** Back to draft: QUEUE/ERROR → DRAFT, keeping the publish date, so the
 *  engine stops considering the group (the iPhone app's swipe, SLA-1953).
 *  A group with a PROCESSING row is left untouched (409 upstream).
 *  `mismatched` counts rows still QUEUE/ERROR after the write. */
export async function unscheduleGroup(ownerId: string, groupId: string): Promise<GroupWriteResult & { drafted: number }> {
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    {
      sql: `UPDATE social_posts SET state = 'DRAFT', attempts = 0, updated_at = ?3
            WHERE group_id = ?1 AND owner_id = ?2 AND state IN ('QUEUE', 'ERROR')
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
      params: [groupId, ownerId, nowSeconds()],
    },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  if (processing > 0) return { drafted: 0, processing, mismatched: 0, publishDates: [] };
  const stored = await readGroupDates(ownerId, groupId);
  const drafts = stored.filter((r) => r.state === 'DRAFT');
  const mismatched = stored.filter((r) => r.state === 'QUEUE' || r.state === 'ERROR').length;
  return { drafted: drafts.length, processing, mismatched, publishDates: uniqueDates(drafts) };
}

/** Schedule a draft: DRAFT → QUEUE (or SCRUB when the post carries media
 *  that still needs the metadata scrub) with a publish date. */
export async function scheduleGroup(ownerId: string, groupId: string, publishDate: number, targetState: 'QUEUE' | 'SCRUB' = 'QUEUE'): Promise<GroupWriteResult & { scheduled: number }> {
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    // Scrub scheduling must MARK the media (the engine reads the per-item
    // flags); json_each rewrites every media object with scrub: true.
    ...(targetState === 'SCRUB'
      ? [
          {
            sql: `UPDATE social_posts
                  SET media = (SELECT json_group_array(json_set(j.value, '$.scrub', json('true'))) FROM json_each(media) j)
                  WHERE group_id = ?1 AND owner_id = ?2 AND state = 'DRAFT'
                    AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
            params: [groupId, ownerId],
          },
        ]
      : []),
    {
      sql: `UPDATE social_posts SET state = ?4, publish_date = ?3, updated_at = ?5
            WHERE group_id = ?1 AND owner_id = ?2 AND state = 'DRAFT'
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
      params: [groupId, ownerId, publishDate, targetState, nowSeconds()],
    },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  if (processing > 0) return { scheduled: 0, processing, mismatched: 0, publishDates: [] };
  const stored = await readGroupDates(ownerId, groupId);
  const promoted = stored.filter((r) => r.state === targetState && r.publish_date === publishDate);
  // A row still DRAFT after the write means the promotion was lost.
  const mismatched = stored.filter((r) => r.state === 'DRAFT').length;
  return { scheduled: promoted.length, processing, mismatched, publishDates: uniqueDates(promoted) };
}

/** States a "posted manually" mark may replace: anything the engine has not
 *  started (PROCESSING) or finished (PUBLISHED). MANUAL itself is included so
 *  a release URL can be added after the fact. */
export const MANUAL_SOURCES: ReadonlyArray<SocialPostRow['state']> = ['QUEUE', 'ERROR', 'DRAFT', 'SCRUB', 'MANUAL'];
const MANUAL_SOURCE_STATES = `(${MANUAL_SOURCES.map((s) => `'${s}'`).join(', ')})`;

/** The user posts (or posted) these rows by hand: → MANUAL, so the engine
 *  never claims them. Undated drafts take `now` as their date so they land on
 *  the calendar. Scoped to one post when `postId`, else the whole group; a
 *  group with a PROCESSING row is left untouched (409 upstream), same as
 *  reschedule. `marked` is the set selected inside the same atomic batch.
 *  `links` maps post id → its own link (routed per platform upstream, see
 *  links.ts); other rows keep theirs. Every marked row's manual lookup
 *  (manual-lookup.ts) is due again — the link may be new. */
export async function markGroupManual(
  ownerId: string,
  target: { groupId?: string; postId?: string },
  links: ReadonlyMap<string, string>,
): Promise<{ marked: number; processing: number }> {
  const now = nowSeconds();
  const scope = target.postId ? 'id = ?1' : 'group_id = ?1';
  const key = target.postId ?? target.groupId ?? '';
  const linkCases = [...links.keys()].map((_, i) => `WHEN ?${4 + 2 * i} THEN ?${5 + 2 * i}`).join(' ');
  const releaseUrl = linkCases ? `CASE id ${linkCases} ELSE release_url END` : 'release_url';
  const results = await rawBatch([
    {
      sql: target.postId
        ? "SELECT COUNT(*) AS n FROM social_posts WHERE id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'"
        : "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [key, ownerId],
    },
    {
      sql: `SELECT id FROM social_posts WHERE ${scope} AND owner_id = ?2 AND state IN ${MANUAL_SOURCE_STATES}
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.${scope} AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
      params: [key, ownerId],
    },
    {
      sql: `UPDATE social_posts
            SET state = 'MANUAL', release_url = ${releaseUrl}, error = NULL, pending_data = NULL,
                publish_date = CASE WHEN publish_date = 0 THEN ?3 ELSE publish_date END, updated_at = ?3,
                metrics_next_at = NULL, metrics_error = NULL
            WHERE ${scope} AND owner_id = ?2 AND state IN ${MANUAL_SOURCE_STATES}
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.${scope} AND p.owner_id = ?2 AND p.state = 'PROCESSING')`,
      params: [key, ownerId, now, ...[...links].flat()],
    },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  return { marked: processing > 0 ? 0 : (results[1] ?? []).length, processing };
}

/** A MANUAL row the user has not posted yet (no link, no platform id): it
 *  may still go back to the auto-poster or be dropped from its group. */
const UNPOSTED_MANUAL = "(state = 'MANUAL' AND release_id IS NULL AND (release_url IS NULL OR release_url = ''))";

/** Manual → auto (SLA-1956): the listed MANUAL rows the user has not posted
 *  yet become QUEUE (or SCRUB, marking their media) at `publishDate`, so the
 *  engine publishes them. Their manual-lookup state and any "is this your
 *  post?" suggestion are dropped. Same PROCESSING guard as reschedule;
 *  `mismatched` counts listed rows that are still MANUAL after the write. */
export async function automateGroup(
  ownerId: string,
  groupId: string,
  ids: string[],
  publishDate: number,
  targetState: 'QUEUE' | 'SCRUB' = 'QUEUE',
): Promise<GroupWriteResult & { automated: number }> {
  if (!ids.length) return { automated: 0, processing: 0, mismatched: 0, publishDates: [] };
  const list = ids.map((_, i) => `?${i + 5}`).join(', ');
  const scope = `group_id = ?1 AND owner_id = ?2 AND id IN (${list}) AND ${UNPOSTED_MANUAL}
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`;
  const params = [groupId, ownerId, publishDate, nowSeconds(), ...ids];
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    ...(targetState === 'SCRUB'
      ? [
          {
            sql: `UPDATE social_posts
                  SET media = (SELECT json_group_array(json_set(j.value, '$.scrub', json('true'))) FROM json_each(media) j)
                  WHERE ${scope}`,
            params,
          },
        ]
      : []),
    {
      sql: `UPDATE social_posts
            SET state = '${targetState}', publish_date = ?3, updated_at = ?4, error = NULL, pending_data = NULL,
                suggestion = NULL, metrics_next_at = NULL, metrics_error = NULL
            WHERE ${scope}`,
      params,
    },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  if (processing > 0) return { automated: 0, processing, mismatched: 0, publishDates: [] };
  const wanted = new Set(ids);
  const stored = (await rawGroupRows(ownerId, groupId)).filter((r) => wanted.has(r.id));
  const automated = stored.filter((r) => r.state === targetState && r.publish_date === publishDate);
  return { automated: automated.length, processing, mismatched: stored.filter((r) => r.state === 'MANUAL').length, publishDates: uniqueDates(automated) };
}

/** Take accounts off a group (SLA-1956): deletes the listed rows that have not
 *  gone out — QUEUE/ERROR/DRAFT/SCRUB, or MANUAL with no link yet. Published
 *  and linked rows stay (callers refuse those upfront). Nothing is touched
 *  while a row of the group is PROCESSING. */
export async function removeGroupPosts(ownerId: string, groupId: string, ids: string[]): Promise<{ removed: number; processing: number }> {
  if (!ids.length) return { removed: 0, processing: 0 };
  const list = ids.map((_, i) => `?${i + 3}`).join(', ');
  const scope = `group_id = ?1 AND owner_id = ?2 AND id IN (${list})
              AND (state IN ('QUEUE', 'ERROR', 'DRAFT', 'SCRUB') OR ${UNPOSTED_MANUAL})
              AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.group_id = ?1 AND p.owner_id = ?2 AND p.state = 'PROCESSING')`;
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    { sql: `SELECT id FROM social_posts WHERE ${scope}`, params: [groupId, ownerId, ...ids] },
    { sql: `DELETE FROM social_posts WHERE ${scope}`, params: [groupId, ownerId, ...ids] },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  return { removed: processing > 0 ? 0 : (results[1] ?? []).length, processing };
}

// ── manual lookup ───────────────────────────────────────────────────────────
// A MANUAL row has no platform id, so no metrics sync and no views on the
// chart. manual-lookup.ts finds it on the account; metrics_next_at doubles as
// the next lookup time on these rows (NULL = due now) and metrics_error as
// the last lookup outcome.

/** MANUAL rows with no platform id whose publish time is past, most overdue first. */
export async function manualPostsDueForLookup(providers: string[], limit: number, now: number, since: number): Promise<SocialPostRow[]> {
  if (!providers.length) return [];
  const list = providers.map((_, i) => `?${i + 4}`).join(', ');
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_posts
              WHERE state = 'MANUAL' AND release_id IS NULL AND publish_date <= ?1 AND publish_date >= ?3
                AND (metrics_next_at IS NULL OR metrics_next_at <= ?1) AND provider IN (${list})
              ORDER BY COALESCE(metrics_next_at, 0) ASC, publish_date ASC LIMIT ?2`,
        params: [now, limit, since, ...providers],
      },
    ]),
  );
}

/** Platform ids already held by the account's rows — never matched twice.
 *  `discovered` maps the ids held by rows discovery.ts imported to their row
 *  id: a MANUAL row that matches one adopts it (adoptDiscovered) instead. */
export async function takenReleaseIds(integrationId: string, releaseIds: string[]): Promise<{ held: Set<string>; discovered: Map<string, string> }> {
  const held = new Set<string>();
  const discovered = new Map<string, string>();
  if (!releaseIds.length) return { held, discovered };
  // Only the listed ids (≤ 50, one listing): social_posts_integration_release_idx
  // reads those rows, not every post the account ever had.
  const list = releaseIds.map((_, i) => `?${i + 2}`).join(', ');
  const found = rows<{ id: string; release_id: string; settings: string | null }>(
    await rawBatch([
      { sql: `SELECT id, release_id, settings FROM social_posts WHERE integration_id = ?1 AND release_id IN (${list})`, params: [integrationId, ...releaseIds] },
    ]),
  );
  for (const r of found) {
    if (isDiscovered(r.settings)) discovered.set(r.release_id, r.id);
    else held.add(r.release_id);
  }
  return { held, discovered };
}

/** True for a row discovery.ts imported (settings.discovered). */
export function isDiscovered(settings: string | null | undefined): boolean {
  if (!settings) return false;
  try {
    return (JSON.parse(settings) as { discovered?: unknown })?.discovered === true;
  } catch {
    return false;
  }
}

/** A MANUAL row whose post discovery.ts already imported: the imported row
 *  (with its metrics history) joins the MANUAL row's group and takes its
 *  owner and settings, and the MANUAL row goes — one row per post. Nothing
 *  happens if the MANUAL row was re-marked or deleted meanwhile. */
export async function adoptDiscovered(manualId: string, discoveredId: string, now = nowSeconds()): Promise<void> {
  const pending = `SELECT 1 FROM social_posts WHERE id = ?2 AND state = 'MANUAL' AND release_id IS NULL`;
  await rawBatch([
    {
      sql: `UPDATE social_posts SET
              group_id = (SELECT group_id FROM social_posts WHERE id = ?2),
              owner_id = (SELECT owner_id FROM social_posts WHERE id = ?2),
              settings = (SELECT settings FROM social_posts WHERE id = ?2),
              updated_at = ?3
            WHERE id = ?1 AND EXISTS (${pending})`,
      params: [discoveredId, manualId, now],
    },
    // Only once the imported row really joined its group (it may have been deleted meanwhile).
    {
      sql: "DELETE FROM social_posts WHERE id = ?1 AND state = 'MANUAL' AND release_id IS NULL AND group_id IN (SELECT group_id FROM social_posts WHERE id = ?2)",
      params: [manualId, discoveredId],
    },
  ]);
}

/** Found on the platform: the row becomes PUBLISHED with the real id and
 *  permalink, and its first metrics sync is due right away (the post has
 *  been live for a while). A row re-marked or deleted meanwhile is left alone. */
export async function markManualFound(id: string, releaseId: string, releaseUrl: string, publishedAt: number, now = nowSeconds()): Promise<void> {
  await rawBatch([
    {
      sql: `UPDATE social_posts SET state = 'PUBLISHED', release_id = ?2, release_url = ?3, published_at = ?4, metrics_next_at = ?5,
              metrics_error = NULL, error = NULL, updated_at = ?5
            WHERE id = ?1 AND state = 'MANUAL' AND release_id IS NULL`,
      params: [id, releaseId, releaseUrl, publishedAt, now],
    },
  ]);
}

/** Not found (yet), or the lookup failed: try again at `nextAt`. */
export async function saveLookupMiss(id: string, message: string, nextAt: number): Promise<void> {
  await rawBatch([
    {
      sql: "UPDATE social_posts SET metrics_next_at = ?2, metrics_error = ?3 WHERE id = ?1 AND state = 'MANUAL'",
      params: [id, nextAt, message.slice(0, 300)],
    },
  ]);
}

// ── own-post discovery (discovery.ts) ──────────────────────────────────────

/** Healthy accounts whose listing is due, never-run first, then most overdue. */
export async function integrationsDueForDiscovery(providers: string[], limit: number, now = nowSeconds()): Promise<SocialIntegrationRow[]> {
  if (!providers.length) return [];
  const list = providers.map((_, i) => `?${i + 3}`).join(', ');
  return rows<SocialIntegrationRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_integrations
              WHERE refresh_needed = 0 AND disabled = 0 AND COALESCE(discovery_next_at, 0) <= ?1 AND provider IN (${list})
              ORDER BY COALESCE(discovery_next_at, 0) ASC LIMIT ?2`,
        params: [now, limit, ...providers],
      },
    ]),
  );
}

/** The account's MANUAL rows still without a platform id, planned in [from, to]. */
export async function pendingManualPosts(integrationId: string, from: number, to: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_posts
              WHERE integration_id = ?1 AND state = 'MANUAL' AND release_id IS NULL AND publish_date >= ?2 AND publish_date <= ?3
              ORDER BY publish_date ASC`,
        params: [integrationId, from, to],
      },
    ]),
  );
}

export interface DiscoveredPost {
  id: string;
  groupId: string;
  releaseId: string;
  releaseUrl: string;
  publishedAt: number;
  content: string;
}

/** Posts found on the account that no row holds: one PUBLISHED group each,
 *  first metrics sync due now. The NOT EXISTS keeps a concurrent publish or
 *  lookup that took the id meanwhile from getting a twin. */
export async function insertDiscoveredPosts(integration: SocialIntegrationRow, posts: DiscoveredPost[], now = nowSeconds()): Promise<void> {
  if (!posts.length) return;
  await rawBatch(
    posts.map((p) => ({
      sql: `INSERT INTO social_posts
              (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, media, release_id, release_url,
               published_at, metrics_next_at, attempts, created_at, updated_at)
            SELECT ?1, ?2, ?3, ?4, ?5, 'PUBLISHED', ?6, ?7, '{"discovered":true}', '[]', ?8, ?9, ?6, ?10, 0, ?10, ?10
            WHERE NOT EXISTS (SELECT 1 FROM social_posts WHERE integration_id = ?4 AND release_id = ?8)`,
      params: [p.id, p.groupId, integration.owner_id, integration.id, integration.provider, p.publishedAt, p.content, p.releaseId, p.releaseUrl, now],
    })),
  );
}

/** A listing ran: posts up to `cursor` are settled; list again at `nextAt`. */
export async function markDiscovered(id: string, cursor: number, nextAt: number): Promise<void> {
  await rawBatch([{ sql: 'UPDATE social_integrations SET discovery_cursor = ?2, discovery_next_at = ?3 WHERE id = ?1', params: [id, cursor, nextAt] }]);
}

/** List these accounts on the next cron tick (a post was just logged as
 *  posted by hand: its suggestion should not wait out DISCOVERY_INTERVAL). */
export async function discoverSoon(integrationIds: string[], now = nowSeconds()): Promise<void> {
  if (!integrationIds.length) return;
  const list = integrationIds.map((_, i) => `?${i + 2}`).join(', ');
  await rawBatch([
    { sql: `UPDATE social_integrations SET discovery_next_at = ?1 WHERE id IN (${list}) AND COALESCE(discovery_next_at, 0) > ?1`, params: [now, ...integrationIds] },
  ]);
}

/** The listing failed: keep the cursor (nothing is skipped), retry at `nextAt`. */
export async function markDiscoveryFailed(id: string, nextAt: number): Promise<void> {
  await rawBatch([{ sql: 'UPDATE social_integrations SET discovery_next_at = ?2 WHERE id = ?1', params: [id, nextAt] }]);
}

/** Live posts of the account published inside the listed range that the
 *  listing no longer shows (likely deleted): their next metrics read — the
 *  one that confirms a deletion — moves up to `now`. A post read in the last
 *  two hours waits (Instagram leaves un-graduated Trial Reels out of the
 *  listing; those must not be re-read every run). */
export async function recheckUnlisted(integrationId: string, listedIds: string[], from: number, until: number, now = nowSeconds()): Promise<void> {
  const list = listedIds.map((_, i) => `?${i + 5}`).join(', ');
  await rawBatch([
    {
      sql: `UPDATE social_posts SET metrics_next_at = ?4
            WHERE integration_id = ?1 AND state = 'PUBLISHED' AND release_id IS NOT NULL AND deleted_at IS NULL
              AND metrics_next_at IS NOT NULL AND metrics_next_at > ?4 AND COALESCE(metrics_synced_at, 0) < ?4 - 7200
              AND published_at >= ?2 AND published_at <= ?3${list ? ` AND release_id NOT IN (${list})` : ''}`,
      params: [integrationId, from, until, now, ...listedIds],
    },
  ]);
}

/** PUBLISHED rows still holding a draft's publish id (never all digits) instead of a post id. */
export async function unpostedDrafts(integrationId: string, since: number, limit: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_posts
              WHERE integration_id = ?1 AND state = 'PUBLISHED' AND release_id GLOB '*[^0-9]*' AND published_at >= ?2
              ORDER BY published_at DESC LIMIT ?3`,
        params: [integrationId, since, limit],
      },
    ]),
  );
}

/** The draft was posted: its row takes the post's id, link and time, and
 *  replaces the row discovery may have imported for it meanwhile. */
export async function linkDraft(id: string, integrationId: string, post: { id: string; permalink: string; publishedAt: number }, now = nowSeconds()): Promise<void> {
  await rawBatch([
    {
      sql: "DELETE FROM social_posts WHERE integration_id = ?1 AND release_id = ?2 AND json_extract(settings, '$.discovered') = 1",
      params: [integrationId, post.id],
    },
    {
      sql: `UPDATE social_posts SET release_id = ?2, release_url = ?3, published_at = ?4, metrics_next_at = ?5, metrics_error = NULL, updated_at = ?5
            WHERE id = ?1 AND state = 'PUBLISHED'`,
      params: [id, post.id, post.permalink, post.publishedAt, now],
    },
  ]);
}

// ── "is this your post?" suggestions (suggestions.ts) ──────────────────────

/** The other accounts' rows of these groups — a post the user cross-posted
 *  by hand went out on each platform at about the same time. */
export async function groupSiblings(groupIds: string[], integrationId: string): Promise<SocialPostRow[]> {
  if (!groupIds.length) return [];
  const list = groupIds.map((_, i) => `?${i + 2}`).join(', ');
  return rows<SocialPostRow>(
    await rawBatch([{ sql: `SELECT * FROM social_posts WHERE integration_id != ?1 AND group_id IN (${list})`, params: [integrationId, ...groupIds] }]),
  );
}

/** Store each row's suggestion state; rows no longer pending are left alone. */
export async function saveSuggestions(updates: Array<{ id: string; suggestion: string | null }>): Promise<void> {
  if (!updates.length) return;
  await rawBatch(
    updates.map((u) => ({
      sql: "UPDATE social_posts SET suggestion = ?2 WHERE id = ?1 AND state = 'MANUAL' AND release_id IS NULL",
      params: [u.id, u.suggestion],
    })),
  );
}

export async function deleteGroup(ownerId: string, groupId: string): Promise<GroupWriteResult & { deleted: number }> {
  const results = await rawBatch([
    {
      sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state = 'PROCESSING'",
      params: [groupId, ownerId],
    },
    { sql: "SELECT COUNT(*) AS n FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state != 'PROCESSING'", params: [groupId, ownerId] },
    { sql: "DELETE FROM social_posts WHERE group_id = ?1 AND owner_id = ?2 AND state != 'PROCESSING'", params: [groupId, ownerId] },
  ]);
  const processing = Number((results[0]?.[0] as { n?: number } | undefined)?.n ?? 0);
  const before = Number((results[1]?.[0] as { n?: number } | undefined)?.n ?? 0);
  const remaining = (await readGroupDates(ownerId, groupId)).filter((r) => r.state !== 'PROCESSING').length;
  return { deleted: before - remaining, processing, mismatched: remaining, publishDates: [] };
}

// ── engine state machine ────────────────────────────────────────────────────

/** Atomically claim due posts: QUEUE → PROCESSING. A concurrent second tick
 *  cannot re-claim the same rows (the WHERE no longer matches), which is the
 *  whole idempotency story of the cron design. */
export async function claimDuePosts(limit: number, atSeconds: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `UPDATE social_posts SET state = 'PROCESSING', updated_at = ?2
              WHERE id IN (
                SELECT id FROM social_posts WHERE state = 'QUEUE' AND publish_date <= ?2 LIMIT ?3
              )
              RETURNING *`,
        params: [atSeconds, atSeconds, limit],
      },
    ]),
  );
}

export async function processingPosts(limit: number): Promise<SocialPostRow[]> {
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: "SELECT * FROM social_posts WHERE state = 'PROCESSING' ORDER BY updated_at ASC LIMIT ?1",
        params: [limit],
      },
    ]),
  );
}

export async function savePendingData(id: string, pendingData: unknown, attempts: number): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_posts SET pending_data = ?2, attempts = ?3, updated_at = ?4 WHERE id = ?1',
      params: [id, JSON.stringify(pendingData), attempts, nowSeconds()],
    },
  ]);
}

export async function saveAttempts(id: string, attempts: number): Promise<void> {
  await rawBatch([{ sql: 'UPDATE social_posts SET attempts = ?2, updated_at = ?3 WHERE id = ?1', params: [id, attempts, nowSeconds()] }]);
}

export async function markPublished(id: string, postId: string, releaseUrl: string): Promise<void> {
  await rawBatch([
    {
      sql: `UPDATE social_posts SET state = 'PUBLISHED', release_id = ?2, release_url = ?3, pending_data = NULL, error = NULL, updated_at = ?4,
              published_at = ?4, metrics_next_at = ?5
            WHERE id = ?1`,
      // First metrics sync one cadence step after publishing — the platform
      // has nothing to count at second zero.
      params: [id, postId, releaseUrl, nowSeconds(), nowSeconds() + 600],
    },
  ]);
}

// ── metrics ─────────────────────────────────────────────────────────────────

/** Published posts whose metrics sync is due, most overdue first. Bounded:
 *  rides the cron tick (partial index social_posts_metrics_due_idx). */
export async function postsDueForMetrics(providers: string[], limit: number, now = nowSeconds()): Promise<SocialPostRow[]> {
  if (!providers.length) return [];
  const list = providers.map((_, i) => `?${i + 3}`).join(', ');
  return rows<SocialPostRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_posts
              WHERE state = 'PUBLISHED' AND metrics_next_at IS NOT NULL AND metrics_next_at <= ?1
                AND release_id IS NOT NULL AND provider IN (${list})
              ORDER BY metrics_next_at ASC LIMIT ?2`,
        params: [now, limit, ...providers],
      },
    ]),
  );
}

export interface MetricsUpdate {
  id: string;
  /** Present = a successful sync (NULL counters = not reported). */
  metrics?: Record<MetricKey, number | null>;
  /** Present = YouTube Analytics answered; absent keeps the stored retention. */
  retention?: PostRetention;
  error?: string | null;
  /** The platform confirmed the post deleted: deleted_at is stamped (kept if already set). */
  deleted?: boolean;
  nextAt: number | null;
}

/** One batch for the whole tick. A failed sync keeps the last counters. */
export async function saveMetrics(updates: MetricsUpdate[], now = nowSeconds()): Promise<void> {
  if (!updates.length) return;
  const statements: RawStatement[] = [];
  for (const u of updates) {
    statements.push(
      u.metrics
        ? {
            sql: `UPDATE social_posts SET ${METRIC_KEYS.map((k, i) => `${k} = ?${i + 4}`).join(', ')}, metrics_synced_at = ?2,
                    metrics_next_at = ?3, metrics_error = NULL, deleted_at = NULL${
                      u.retention
                        ? `, engaged_views = ?${METRIC_KEYS.length + 4}, avg_view_pct = ?${METRIC_KEYS.length + 5}, avg_view_secs = ?${METRIC_KEYS.length + 6},
                    stayed_to_watch = ?${METRIC_KEYS.length + 7}, retention_curve = ?${METRIC_KEYS.length + 8}`
                        : ''
                    } WHERE id = ?1`,
            params: [
              u.id,
              now,
              u.nextAt,
              ...METRIC_KEYS.map((k) => u.metrics![k]),
              ...(u.retention
                ? [u.retention.engagedViews, u.retention.avgViewPercentage, u.retention.avgViewDurationSecs, u.retention.stayedToWatch, u.retention.curve ? JSON.stringify(u.retention.curve) : null]
                : []),
            ],
          }
        : {
            sql: `UPDATE social_posts SET metrics_next_at = ?2, metrics_error = ?3${u.deleted ? ', deleted_at = COALESCE(deleted_at, ?4)' : ''} WHERE id = ?1`,
            params: [u.id, u.nextAt, (u.error ?? '').slice(0, 300) || null, ...(u.deleted ? [now] : [])],
          },
    );
    // Today's snapshot for the stats chart; a later sync the same UTC day overwrites it.
    if (u.metrics) {
      const m = u.metrics;
      statements.push({
        sql: `INSERT INTO social_post_metrics_daily (post_id, day, views, likes, comments, shares, saves, reach, synced_at)
              VALUES (?1, date(?2, 'unixepoch'), ?3, ?4, ?5, ?6, ?7, ?8, ?2)
              ON CONFLICT(post_id, day) DO UPDATE SET views = excluded.views, likes = excluded.likes, comments = excluded.comments,
                shares = excluded.shares, saves = excluded.saves, reach = excluded.reach, synced_at = excluded.synced_at`,
        params: [u.id, now, m.views, m.likes, m.comments, m.shares, m.saves, m.reach],
      });
    }
  }
  await rawBatch(statements);
}

/** Account-level result of the last insights call (Instagram). */
export async function saveInsightsStatus(statuses: Map<string, string>): Promise<void> {
  if (!statuses.size) return;
  await rawBatch(
    [...statuses].map(([id, status]) => ({
      sql: 'UPDATE social_integrations SET insights_status = ?2 WHERE id = ?1',
      params: [id, status.slice(0, 160)],
    })),
  );
}

export async function markError(id: string, error: string): Promise<void> {
  await rawBatch([
    {
      sql: `UPDATE social_posts SET state = 'ERROR', error = ?2, pending_data = NULL, updated_at = ?3 WHERE id = ?1`,
      params: [id, error.slice(0, 500), nowSeconds()],
    },
  ]);
}

export async function releaseBackToQueue(id: string, error: string): Promise<void> {
  await rawBatch([
    {
      sql: `UPDATE social_posts SET state = 'QUEUE', error = ?2, pending_data = NULL, updated_at = ?3 WHERE id = ?1`,
      params: [id, error.slice(0, 500), nowSeconds()],
    },
  ]);
}
