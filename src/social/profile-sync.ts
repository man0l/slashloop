// Account profile sync — re-reads each connected account's handle, display
// name and avatar from the platform (/me), so a rename on Instagram/YouTube/…
// replaces the label stored at connect time (SLA-1816). Every token refresh
// already stores the profile it reads; this covers the accounts whose tokens
// renew rarely (Instagram/Threads ~60 days, Pinterest ~30).
//
// Rides the social cron tick (api/cron/social.ts) like the metrics sync: one
// LIMIT query that returns zero rows between due syncs, a couple of platform
// calls when one is due. A failed read never flags the account — publishing
// and the refresh scan own that — it just retries the next interval — backing off to daily, then weekly, while
// the platform keeps returning no usable profile (SLA-1855).

import { createRegistry, getProvider } from './registry.js';
import * as store from './store.js';
import { isSubrequestLimit } from './errors.js';
import type { SocialConfig } from './types.js';

export interface ProfileSyncReport {
  due: number;
  /** Rows whose stored handle/name/avatar were re-read. */
  synced: number;
  /** Rows whose handle or name actually changed. */
  renamed: number;
  failed: number;
}

export async function socialProfileSyncTick(
  cfg: SocialConfig,
  options: { limit?: number; nowSeconds?: number } = {},
): Promise<ProfileSyncReport> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);
  const due = await store.integrationsDueForProfileSync(options.limit ?? 2, now);

  const report: ProfileSyncReport = { due: due.length, synced: 0, renamed: 0, failed: 0 };
  for (const integration of due) {
    const provider = getProvider(registry, integration.provider);
    if (!provider.fetchProfile) {
      await store.markProfileSynced(integration.id, now);
      continue;
    }
    try {
      const account = await provider.fetchProfile(cfg, integration.token);
      const mismatch = account.internalId !== integration.internal_id;
      if (mismatch || !store.usableProfile(account)) {
        // Nothing to relabel from — back off (daily, then weekly) rather than
        // re-reading and warning every interval; warn only on the first miss.
        const misses = await store.markProfileUnusable(integration.id, integration.profile_sync_misses ?? 0, now);
        report.failed++;
        const why = mismatch ? 'token resolves to a different account id' : 'profile has no handle/name beyond the platform id';
        const line = `[social] profile sync for ${integration.provider} ${integration.id}: platform returned no usable profile for this account (${why}; miss ${misses})`;
        if (misses === 1) console.warn(line);
        else console.info(line);
        continue;
      }
      await store.updateIntegrationProfile(integration.id, account, now);
      report.synced++;
      if (account.profile !== integration.profile || account.name !== integration.name) {
        report.renamed++;
        console.log(`[social] ${integration.provider} ${integration.id} renamed: @${integration.profile} → @${account.profile}`);
      }
    } catch (err) {
      report.failed++;
      console.warn(`[social] profile sync failed for ${integration.provider} ${integration.id}: ${(err as Error).message}`);
      // Past the invocation's fetch cap every further call fails the same way;
      // leave the row due so the next tick (a fresh invocation) retries it.
      if (isSubrequestLimit(err)) break;
      await store.markProfileSynced(integration.id, now);
    }
  }
  return report;
}
