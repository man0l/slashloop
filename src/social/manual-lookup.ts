// Manual-post lookup — a post the user made by hand (state MANUAL) has no
// platform id, so the metrics sync never reads it and its views never reach
// the stats chart. This phase finds it on the connected account through the
// platform's own API (no scraping) and promotes the row to PUBLISHED with the
// real id and permalink; the metrics sync takes it from there.
//
// Matching, per row:
//   - its link carries a shortcode → the account post with that shortcode;
//   - no usable link → a post whose caption (or YouTube title) starts like
//     ours, published in a window around the planned time (closest wins). This is also how
//     Instagram's automatic share to Threads is found for the Threads row.
//   - no caption match either (the user retyped the title when uploading,
//     SLA-1940) → the account's only free post published near the planned
//     time, when no other pending MANUAL row of the account could claim it
//     (planned near it too, or its caption matches it).
// A platform id another row of the account already holds is never taken —
// except by a row discovery.ts imported for a post made outside Slashloop:
// the MANUAL row adopts it (one row per post, metrics history kept).
//
// Rides the social cron tick (api/cron/social.ts, */2). Retry cadence decays
// with the time since the planned publish time (an auto-share can land a
// minute or more after the reel):
//   first hour  → every 2 minutes
//   next 47h    → every 30 minutes
//   after that  → every 12 hours, until LOOKUP_WINDOW after the planned time

import { createRegistry, getProvider } from './registry.js';
import * as store from './store.js';
import { isSubrequestLimit } from './errors.js';
import { postShortcode } from './links.js';
import { withFreshToken } from './metrics.js';
import type { ProviderId, RecentPost, SocialConfig, SocialIntegrationRow, SocialPostRow } from './types.js';

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** Rows older than this (past their planned time) are no longer looked up. */
export const LOOKUP_WINDOW = 30 * 24 * HOUR;
/** Caption matches must be published within [planned − before, planned + after]. */
export const MATCH_BEFORE = 24 * HOUR;
const MATCH_AFTER = 72 * HOUR;
/** Compared caption prefix, and the shortest prefix that counts as a match. */
const CAPTION_PREFIX = 40;
const CAPTION_MIN = 12;
/** Time-only matches must be published within [planned − before, planned + after]. */
export const NEAR_BEFORE = 2 * HOUR;
export const NEAR_AFTER = 12 * HOUR;

/** Seconds until the next lookup for a row `ageSeconds` past its planned time. */
export function lookupInterval(ageSeconds: number): number {
  if (ageSeconds < HOUR) return 2 * MINUTE;
  if (ageSeconds < 48 * HOUR) return 30 * MINUTE;
  return 12 * HOUR;
}

/** Lowercased words, links and punctuation dropped — captions survive a
 *  cross-post with different spacing, emoji and link previews. */
export function captionKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}#@]+/gu, ' ')
    .trim();
}

function captionsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const n = Math.min(CAPTION_PREFIX, a.length, b.length);
  return n >= CAPTION_MIN && a.slice(0, n) === b.slice(0, n);
}

type Want = { releaseUrl: string | null; publishDate: number; caption: string };

export function captionHit(want: Want, p: RecentPost): boolean {
  const caption = captionKey(want.caption);
  return (
    p.publishedAt >= want.publishDate - MATCH_BEFORE &&
    p.publishedAt <= want.publishDate + MATCH_AFTER &&
    (captionsMatch(caption, captionKey(p.text)) || (!!p.title && captionsMatch(caption, captionKey(p.title))))
  );
}

function isNear(p: RecentPost, publishDate: number): boolean {
  return p.publishedAt >= publishDate - NEAR_BEFORE && p.publishedAt <= publishDate + NEAR_AFTER;
}

/** The row's own link or caption names this post (no time-only guess). */
export function claims(row: SocialPostRow, p: RecentPost): boolean {
  const code = postShortcode(row.provider, row.release_url);
  return code ? postShortcode(row.provider, p.permalink) === code : captionHit(wantOf(row), p);
}

/** `others`: the account's other pending MANUAL rows — a time-only match is
 *  only made when none of them could claim the post. */
export function matchRecentPost(
  provider: ProviderId,
  recent: RecentPost[],
  want: Want,
  taken: ReadonlySet<string>,
  others: Want[] = [],
): RecentPost | null {
  const pool = recent.filter((p) => !taken.has(p.id));
  const code = postShortcode(provider, want.releaseUrl);
  if (code) return pool.find((p) => postShortcode(provider, p.permalink) === code) ?? null;
  const hits = pool.filter((p) => captionHit(want, p));
  hits.sort((a, b) => Math.abs(a.publishedAt - want.publishDate) - Math.abs(b.publishedAt - want.publishDate));
  if (hits[0]) return hits[0];
  const near = pool.filter((p) => isNear(p, want.publishDate));
  if (near.length !== 1) return null;
  const [only] = near;
  return others.some((o) => isNear(only, o.publishDate) || captionHit(o, only)) ? null : only;
}

export const wantOf = (post: SocialPostRow): Want => ({ releaseUrl: post.release_url, publishDate: post.publish_date, caption: post.content ?? '' });

/** The account's held platform ids (store.takenReleaseIds), updated as rows
 *  are resolved within a tick. */
export type HeldIds = Awaited<ReturnType<typeof store.takenReleaseIds>>;

/** Match one MANUAL row against the account's listing and write the outcome:
 *  a free post promotes the row; a post discovery.ts already imported is
 *  adopted (the imported row joins this row's group, this row goes).
 *  `pending` is the account's pending MANUAL rows (store.pendingManualPosts);
 *  a resolved row is removed from it. */
export async function resolveManual(post: SocialPostRow, recent: RecentPost[], ids: HeldIds, now: number, pending: SocialPostRow[] = []): Promise<boolean> {
  const others = pending.filter((p) => p.id !== post.id).map(wantOf);
  const hit = matchRecentPost(post.provider, recent, wantOf(post), ids.held, others);
  if (!hit) return false;
  const at = pending.findIndex((p) => p.id === post.id);
  if (at >= 0) pending.splice(at, 1);
  const imported = ids.discovered.get(hit.id);
  if (imported) {
    await store.adoptDiscovered(post.id, imported, now);
    ids.discovered.delete(hit.id);
  } else {
    await store.markManualFound(post.id, hit.id, hit.permalink, hit.publishedAt, now);
  }
  ids.held.add(hit.id);
  return true;
}

export interface ManualLookupOptions {
  /** Max rows looked up per tick (shares the cron's subrequest budget). */
  limit?: number;
  nowSeconds?: number;
}

export interface ManualLookupReport {
  due: number;
  found: number;
  /** Looked up fine, not on the account (yet) — retried on the cadence. */
  missing: number;
  failed: number;
}

export async function socialManualLookupTick(cfg: SocialConfig, options: ManualLookupOptions = {}): Promise<ManualLookupReport> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);
  const providers = [...registry.values()].filter((p) => typeof p.recentPosts === 'function').map((p) => p.identifier);
  const due = await store.manualPostsDueForLookup(providers, options.limit ?? 4, now, now - LOOKUP_WINDOW);
  const report: ManualLookupReport = { due: due.length, found: 0, missing: 0, failed: 0 };

  // One listing per account per tick, however many of its rows are due.
  const integrations = new Map<string, SocialIntegrationRow | undefined>();
  const recent = new Map<string, RecentPost[]>();
  const taken = new Map<string, HeldIds>();
  const pending = new Map<string, SocialPostRow[]>();

  for (const post of due) {
    const nextAt = now + lookupInterval(Math.max(0, now - post.publish_date));
    if (!integrations.has(post.integration_id)) integrations.set(post.integration_id, await store.getIntegration(post.integration_id));
    const integration = integrations.get(post.integration_id);
    if (!integration || integration.disabled || integration.refresh_needed) {
      await store.saveLookupMiss(post.id, 'Account disconnected', now + 24 * HOUR);
      report.failed++;
      continue;
    }
    const provider = getProvider(registry, post.provider);
    try {
      if (!recent.has(integration.id)) {
        recent.set(
          integration.id,
          await withFreshToken(provider, cfg, integration, now, (token) =>
            provider.recentPosts!({ token, integration: { internalId: integration.internal_id, profile: integration.profile ?? '' } }),
          ),
        );
      }
      if (!taken.has(integration.id)) taken.set(integration.id, await store.takenReleaseIds(integration.id, recent.get(integration.id)!.map((p) => p.id)));
      if (!pending.has(integration.id)) pending.set(integration.id, await store.pendingManualPosts(integration.id, now - LOOKUP_WINDOW, now + MATCH_BEFORE));
      if (await resolveManual(post, recent.get(integration.id)!, taken.get(integration.id)!, now, pending.get(integration.id)!)) {
        report.found++;
      } else {
        await store.saveLookupMiss(post.id, `Not found on ${provider.name} yet`, nextAt);
        report.missing++;
      }
    } catch (err) {
      // Invocation fetch cap: every later call fails too — the rest stay due.
      if (isSubrequestLimit(err)) break;
      const message = (err as Error).message || 'lookup failed';
      console.warn(`[social] manual lookup ${post.provider} post ${post.id}: ${message}`);
      await store.saveLookupMiss(post.id, message, nextAt);
      report.failed++;
    }
  }
  return report;
}
