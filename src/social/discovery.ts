// Own-post discovery (SLA-1899) — a post the user makes on a connected account
// outside Slashloop (straight in the Instagram app, no Slashloop row at all)
// had no row, so the metrics sync never read it and the stats never counted
// it. This phase lists each account's latest posts through the platform's own
// API (the same recentPosts listing manual-lookup.ts uses; no scraping) and:
//
//   1. resolves the account's unfinished drafts (linkPostedDrafts) and pending
//      MANUAL rows first (resolveManual), so a post the user planned in
//      Slashloop lands on its own row, not a twin;
//   2. imports every other post no row holds as a PUBLISHED row of its own
//      group (settings.discovered = true), first metrics sync due now;
//   3. files an "is this your post?" suggestion on every MANUAL row still
//      unmatched (suggestions.ts) — the user confirms it with one tap;
//   4. moves up the metrics read of the account's posts the listing no longer
//      shows, so a post the user deleted reads "Deleted" within the hour
//      (metrics.ts confirms it and stamps deleted_at).
//
// Only posts published after the account's discovery_cursor are imported
// (the first run backfills LOOKUP_WINDOW), so an import the user deletes is
// not brought back. Posts younger than GRACE wait for the next run: the engine
// may be between the platform's publish call and writing the id to its row.
//
// Rides the social cron tick (api/cron/social.ts, */2) after the manual
// lookup: a couple of accounts per tick, each every DISCOVERY_INTERVAL.

import { createRegistry, getProvider } from './registry.js';
import * as store from './store.js';
import { isMetricsUnavailable, isSubrequestLimit } from './errors.js';
import { METRICS_WINDOW, withFreshToken } from './metrics.js';
import { captionHit, claims, LOOKUP_WINDOW, MATCH_BEFORE, resolveManual, wantOf, type HeldIds } from './manual-lookup.js';
import { refreshSuggestions } from './suggestions.js';
import type { RecentPost, SocialConfig, SocialIntegrationRow, SocialPostRow, SocialProvider } from './types.js';

const MINUTE = 60;

/** How often each account is listed. */
export const DISCOVERY_INTERVAL = 30 * MINUTE;
/** Posts younger than this are left for the next run. */
export const DISCOVERY_GRACE = 10 * MINUTE;

export interface DiscoveryOptions {
  /** Max accounts listed per tick (shares the cron's subrequest budget). */
  limit?: number;
  nowSeconds?: number;
}

export interface DiscoveryReport {
  due: number;
  /** Posts made outside Slashloop, now tracked. */
  imported: number;
  /** MANUAL rows resolved against the listing. */
  matched: number;
  /** MANUAL rows that now carry an "is this your post?" candidate. */
  suggested: number;
  failed: number;
}

export async function socialDiscoveryTick(cfg: SocialConfig, options: DiscoveryOptions = {}): Promise<DiscoveryReport> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);
  const providers = [...registry.values()].filter((p) => typeof p.recentPosts === 'function').map((p) => p.identifier);
  const due = await store.integrationsDueForDiscovery(providers, options.limit ?? 2, now);
  const report: DiscoveryReport = { due: due.length, imported: 0, matched: 0, suggested: 0, failed: 0 };

  for (const integration of due) {
    const provider = getProvider(registry, integration.provider);
    try {
      const recent = await withFreshToken(provider, cfg, integration, now, (token) =>
        provider.recentPosts!({ token, integration: { internalId: integration.internal_id, profile: integration.profile ?? '' } }),
      );
      await saveListable(integration, 'ok');
      const ids = await store.takenReleaseIds(integration.id, recent.map((p) => p.id));

      const pending = await store.pendingManualPosts(integration.id, now - LOOKUP_WINDOW, now + MATCH_BEFORE);
      if (provider.publishedDraftId) await linkPostedDrafts(provider, integration, recent, ids, pending, now);
      for (const post of [...pending]) {
        if (await resolveManual(post, recent, ids, now, pending)) report.matched++;
      }

      const since = integration.discovery_cursor ?? now - LOOKUP_WINDOW;
      const until = now - DISCOVERY_GRACE;
      const fresh = recent.filter((p) => p.publishedAt > since && p.publishedAt <= until && !ids.held.has(p.id) && !ids.discovered.has(p.id));
      await store.insertDiscoveredPosts(
        integration,
        fresh.map((p) => ({
          id: crypto.randomUUID(),
          groupId: crypto.randomUUID(),
          releaseId: p.id,
          releaseUrl: p.permalink,
          publishedAt: p.publishedAt,
          content: p.title || p.text,
        })),
        now,
      );
      report.suggested += await refreshSuggestions(integration.id, recent, ids, now);
      // The listing is the newest posts only: an older post missing from it
      // may just be past the page, so only its listed range is judged.
      if (recent.length) {
        const oldest = Math.min(...recent.map((p) => p.publishedAt));
        await store.recheckUnlisted(integration.id, recent.map((p) => p.id), Math.max(oldest, now - METRICS_WINDOW), until, now);
      }
      await store.markDiscovered(integration.id, Math.max(since, until), now + DISCOVERY_INTERVAL);
      report.imported += fresh.length;
      if (fresh.length) console.log(`[social] discovered ${fresh.length} ${integration.provider} post(s) on @${integration.profile ?? integration.id}`);
    } catch (err) {
      // Invocation fetch cap: every later call fails too — the rest stay due.
      if (isSubrequestLimit(err)) break;
      report.failed++;
      if (isMetricsUnavailable(err)) await saveListable(integration, 'missing_permission');
      else console.warn(`[social] discovery ${integration.provider} ${integration.id}: ${(err as Error).message || 'listing failed'}`);
      await store.markDiscoveryFailed(integration.id, now + DISCOVERY_INTERVAL);
    }
  }
  return report;
}

/** TikTok lists an account's videos only with the video.list grant: keep
 *  whether it has it, so list_social_accounts can ask for a reconnect.
 *  (Other platforms' insights_status is written by the metrics sync.) */
async function saveListable(integration: SocialIntegrationRow, status: 'ok' | 'missing_permission'): Promise<void> {
  if (integration.provider !== 'tiktok' || integration.insights_status === status) return;
  await store.saveInsightsStatus(new Map([[integration.id, status]]));
}

/** Drafts read per account and run, and how many of them (the newest) are
 *  looked up on the platform. */
const DRAFTS_READ = 50;
const DRAFTS_PER_RUN = 5;

/** A draft Slashloop sent whose video the user then posted: its row takes the
 *  real post id, so it is tracked instead of a twin. The platform names the
 *  post only when that very draft was finished in the app; a video uploaded by
 *  hand instead is found by its caption, posted after the draft was sent. */
async function linkPostedDrafts(provider: SocialProvider, integration: SocialIntegrationRow, recent: RecentPost[], ids: HeldIds, pending: SocialPostRow[], now: number): Promise<void> {
  if (!recent.length) return;
  const link = async (draft: SocialPostRow, post: RecentPost) => {
    await store.linkDraft(draft.id, integration.id, post, now);
    ids.discovered.delete(post.id);
    ids.held.add(post.id);
  };

  const unlinked: SocialPostRow[] = [];
  for (const [i, draft] of (await store.unpostedDrafts(integration.id, now - LOOKUP_WINDOW, DRAFTS_READ)).entries()) {
    let post: RecentPost | undefined;
    try {
      const id = i < DRAFTS_PER_RUN ? await provider.publishedDraftId!(integration.token, draft.release_id!) : null;
      post = id ? recent.find((p) => p.id === id) : undefined;
    } catch (err) {
      if (isSubrequestLimit(err)) throw err;
      console.warn(`[social] draft ${draft.id}: ${(err as Error).message}`);
    }
    if (post) await link(draft, post);
    else unlinked.push(draft);
  }

  // Newest draft first, each taking the first matching video after it: the
  // same caption sent twice pairs up in order.
  const oldestFirst = [...recent].sort((a, b) => a.publishedAt - b.publishedAt);
  for (const draft of unlinked) {
    const post = oldestFirst.find(
      (p) => !ids.held.has(p.id) && p.publishedAt >= draft.publish_date && captionHit(wantOf(draft), p) && !pending.some((row) => claims(row, p)),
    );
    if (post) await link(draft, post);
  }
}
