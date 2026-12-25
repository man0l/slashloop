// Own-post discovery (SLA-1899) — a post the user makes on a connected account
// outside Slashloop (straight in the Instagram app, no Slashloop row at all)
// had no row, so the metrics sync never read it and the stats never counted
// it. This phase lists each account's latest posts through the platform's own
// API (the same recentPosts listing manual-lookup.ts uses; no scraping) and:
//
//   1. resolves the account's pending MANUAL rows first (resolveManual), so a
//      post the user planned in Slashloop lands on its own row, not a twin;
//      and the account's drafts (TikTok: uploads land in the creator's inbox,
//      who posts them in the app) take the id of the video posted from them;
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
import { isSubrequestLimit } from './errors.js';
import { METRICS_WINDOW, withFreshToken } from './metrics.js';
import { LOOKUP_WINDOW, MATCH_BEFORE, matchRecentPost, resolveManual } from './manual-lookup.js';
import { refreshSuggestions } from './suggestions.js';
import type { RecentPost, SocialConfig, SocialIntegrationRow } from './types.js';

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
      const ids = await store.takenReleaseIds(integration.id, recent.map((p) => p.id));

      const pending = await store.pendingManualPosts(integration.id, now - LOOKUP_WINDOW, now + MATCH_BEFORE);
      for (const post of [...pending]) {
        if (await resolveManual(post, recent, ids, now, pending)) report.matched++;
      }

      if (provider.draftReleaseUrl) report.matched += await resolveDrafts(integration, provider.draftReleaseUrl, recent, ids, now);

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
      console.warn(`[social] discovery ${integration.provider} ${integration.id}: ${(err as Error).message || 'listing failed'}`);
      await store.markDiscoveryFailed(integration.id, now + DISCOVERY_INTERVAL);
    }
  }
  return report;
}

/** Give each draft row the video the creator posted from it: one published
 *  after the draft landed whose caption matches, else the only free one posted
 *  soon after that no other draft could claim (matchRecentPost). */
async function resolveDrafts(integration: SocialIntegrationRow, draftUrl: string, recent: RecentPost[], ids: store.HeldReleaseIds, now: number): Promise<number> {
  const drafts = await store.pendingDraftPosts(integration.id, draftUrl, now - LOOKUP_WINDOW);
  const want = (d: (typeof drafts)[number]) => ({ releaseUrl: null, publishDate: d.published_at ?? d.publish_date, caption: d.content ?? '' });
  let matched = 0;
  for (const draft of drafts) {
    const sentAt = draft.published_at ?? draft.publish_date;
    const taken = new Set([...ids.held, ...ids.discovered.keys()]);
    const hit = matchRecentPost(
      integration.provider,
      recent.filter((p) => p.publishedAt >= sentAt - DISCOVERY_GRACE),
      want(draft),
      taken,
      drafts.filter((d) => d.id !== draft.id && d.release_url === draftUrl).map(want),
    );
    if (!hit) continue;
    await store.markDraftFound(draft.id, draftUrl, hit.id, hit.permalink, hit.publishedAt, now);
    ids.held.add(hit.id);
    draft.release_url = hit.permalink;
    matched++;
  }
  return matched;
}
