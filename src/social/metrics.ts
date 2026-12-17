// Post metrics sync — views, likes, comments and the platform-specific
// counters (METRIC_KEYS: saves, shares, reposts, reach, clicks…) for published posts, shown
// on the calendar. Rides the social cron tick (api/cron/social.ts, */2) like
// the token-refresh scan: one indexed LIMIT query that returns zero rows
// between due syncs, so no extra cron trigger is needed.
//
// Cadence (decays with post age, anchored on published_at):
//   first 12h      → every 10 minutes
//   next 48h       → hourly
//   after that     → daily, until METRICS_WINDOW after publishing
//
// Past the window the post gets one last sync and is never read again
// (metrics_next_at = NULL): old posts' stats stay as last synced. A post the
// platform reports deleted twice in a row (an hour apart, so a lagging replica
// on a fresh upload cannot trip it) is frozen the same way (SLA-1810) and
// stamped deleted_at, so the calendar shows it as "Deleted" (SLA-1955).
//
// A post whose stats the app may not read (Facebook #10) keeps its counters
// and is retried daily as metrics_unavailable, quietly.
//
// A failed sync — or a stale read whose views went backwards — keeps the last
// counters and retries on the normal cadence; a credential failure flags the
// account exactly like the publish path does.

import { createRegistry, getProvider } from './registry.js';
import * as store from './store.js';
import { isAuthFailure, isMetricsUnavailable, isPostGone, isSubrequestLimit, RefreshTokenError } from './errors.js';
import { METRIC_KEYS } from './types.js';
import type { MetricKey, MetricsContext, PostMetrics, SocialConfig, SocialIntegrationRow, SocialPostRow, SocialProvider } from './types.js';

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/** Posts older than this (since publishing) are no longer synced. */
export const METRICS_WINDOW = 30 * 24 * HOUR;
/** metrics_error of a post the platform did not find once; a second miss freezes it. */
const NOT_FOUND = 'Not found on the platform';
/** metrics_error prefix of a post the app has no permission to read; it is retried daily so it heals once Meta grants access. */
const UNAVAILABLE = 'metrics_unavailable';
const DELETED = 'Deleted on the platform — stats frozen at the last sync';

/** Seconds until the next sync for a post `ageSeconds` after publishing. */
export function metricsInterval(ageSeconds: number): number {
  if (ageSeconds < 12 * HOUR) return 10 * MINUTE;
  if (ageSeconds < 60 * HOUR) return HOUR;
  return 24 * HOUR;
}

/** Next sync time, or null once the post is past METRICS_WINDOW. */
export function nextMetricsAt(publishedAt: number, now: number): number | null {
  const age = Math.max(0, now - publishedAt);
  return age >= METRICS_WINDOW ? null : now + metricsInterval(age);
}

export interface MetricsTickOptions {
  /** Max posts synced per tick (shares the cron's subrequest budget). */
  limit?: number;
  nowSeconds?: number;
}

export interface MetricsReport {
  due: number;
  synced: number;
  /** Fetched fine but views went backwards — last counters kept. */
  stale: number;
  failed: number;
  /** The platform no longer has the post: first miss rechecked, second frozen. */
  gone: number;
  /** The app lacks the permission to read the post's stats — retried daily. */
  unavailable: number;
}

export async function socialMetricsTick(cfg: SocialConfig, options: MetricsTickOptions = {}): Promise<MetricsReport> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);
  const providers = [...registry.values()].filter((p) => typeof p.fetchMetrics === 'function').map((p) => p.identifier);
  const due = await store.postsDueForMetrics(providers, options.limit ?? 6, now);
  const report: MetricsReport = { due: due.length, synced: 0, stale: 0, failed: 0, gone: 0, unavailable: 0 };
  if (!due.length) return report;

  const integrations = new Map<string, SocialIntegrationRow | undefined>();
  const updates: store.MetricsUpdate[] = [];
  const insights = new Map<string, string>();

  for (const post of due) {
    const nextAt = nextMetricsAt(post.published_at ?? post.publish_date, now);
    if (!integrations.has(post.integration_id)) integrations.set(post.integration_id, await store.getIntegration(post.integration_id));
    const integration = integrations.get(post.integration_id);
    if (!integration || integration.disabled || integration.refresh_needed) {
      // Nothing to call with — check back on the slow cadence.
      updates.push({ id: post.id, error: 'Account disconnected', nextAt: nextAt === null ? null : now + 24 * HOUR });
      report.failed++;
      continue;
    }
    try {
      const raw = await fetchWithRefresh(registry, cfg, post, integration, now);
      if (raw.insightsStatus && raw.insightsStatus !== integration.insights_status) {
        insights.set(integration.id, raw.insightsStatus);
        integration.insights_status = raw.insightsStatus;
        if (raw.insightsStatus !== 'ok') console.warn(`[social] insights unavailable for ${post.provider} account ${integration.id}: ${raw.insightsStatus}`);
      }
      const metrics = normalize(raw);
      if (isStaleRead(post, metrics)) {
        // Lifetime views don't shrink; a drop (YouTube answers 0 from a lagging
        // replica on fresh uploads) is a stale read — keep the last counters.
        console.info(`[social] metrics ${post.provider} post ${post.id}: stale read (views ${post.views} → ${metrics.views}), kept last counters`);
        updates.push({ id: post.id, error: null, nextAt });
        report.stale++;
        continue;
      }
      updates.push({ id: post.id, metrics, ...(raw.retention ? { retention: raw.retention } : {}), nextAt });
      report.synced++;
    } catch (err) {
      // Invocation fetch cap: every later call fails too — the rest stay due.
      if (isSubrequestLimit(err)) break;
      if (isPostGone(err)) {
        // Deleted (or mid-deletion): keep the last counters. Recheck once in
        // an hour, then stop reading the post for good.
        const confirmed = post.metrics_error?.startsWith(NOT_FOUND) ?? false;
        console.info(`[social] metrics ${post.provider} post ${post.id}: not found on the platform${confirmed ? ', frozen' : ', rechecking in 1h'}`);
        updates.push(confirmed ? { id: post.id, error: DELETED, deleted: true, nextAt: null } : { id: post.id, error: NOT_FOUND, nextAt: nextAt === null ? null : now + HOUR });
        report.gone++;
        continue;
      }
      if (isMetricsUnavailable(err)) {
        // A permission the app lacks, not a fault: cool down to daily, log once.
        const first = !post.metrics_error?.startsWith(UNAVAILABLE);
        if (first) console.info(`[social] metrics ${post.provider} post ${post.id}: unavailable (app permission missing), retrying daily`);
        updates.push({ id: post.id, error: `${UNAVAILABLE}: ${(err as Error).message.slice(0, 160)}`, nextAt: nextAt === null ? null : now + 24 * HOUR });
        report.unavailable++;
        continue;
      }
      const message = (err as Error).message || 'metrics sync failed';
      console.warn(`[social] metrics ${post.provider} post ${post.id}: ${message}`);
      updates.push({ id: post.id, error: message, nextAt });
      report.failed++;
    }
  }

  await store.saveMetrics(updates, now);
  await store.saveInsightsStatus(insights);
  return report;
}

async function fetchWithRefresh(
  registry: ReturnType<typeof createRegistry>,
  cfg: SocialConfig,
  post: SocialPostRow,
  integration: SocialIntegrationRow,
  now: number,
): Promise<PostMetrics> {
  const provider = getProvider(registry, post.provider);
  const ctx: Omit<MetricsContext, 'token'> = {
    releaseId: post.release_id ?? '',
    releaseUrl: post.release_url,
    integration: { internalId: integration.internal_id, profile: integration.profile ?? '' },
    publishedAt: post.published_at ?? post.publish_date,
  };
  return withFreshToken(provider, cfg, integration, now, (token) => provider.fetchMetrics!({ ...ctx, token }));
}

/** Call the platform with the account's token: refreshed first when it is
 *  about to expire, and once more after a token rejection. A failed refresh
 *  flags the account for reconnect, exactly like the publish path. */
export async function withFreshToken<T>(
  provider: SocialProvider,
  cfg: SocialConfig,
  integration: SocialIntegrationRow,
  now: number,
  call: (token: string) => Promise<T>,
): Promise<T> {
  const expired = integration.token_expires_at !== null && integration.token_expires_at <= now + 60;
  let refreshed = false;
  const refresh = async () => {
    if (!integration.refresh_token) throw new RefreshTokenError();
    try {
      const fresh = await provider.refreshToken(cfg, integration.refresh_token);
      await store.updateIntegrationTokens(integration.id, fresh.accessToken, fresh.refreshToken, now + (fresh.expiresIn ?? 0), fresh);
      // Later posts on the same account reuse the cached row.
      integration.token = fresh.accessToken;
      integration.token_expires_at = now + (fresh.expiresIn ?? 0);
      refreshed = true;
    } catch (err) {
      if (isAuthFailure(err)) await store.markIntegrationRefreshNeeded(integration.id, 'Token refresh failed — please reconnect this account');
      throw err;
    }
  };

  if (expired) await refresh();
  try {
    return await call(integration.token);
  } catch (err) {
    if (!(err instanceof RefreshTokenError) || refreshed) throw err;
    await refresh();
    return await call(integration.token);
  }
}

/** Views went backwards since the last stored sync. */
function isStaleRead(post: SocialPostRow, metrics: Record<MetricKey, number | null>): boolean {
  const before = post.views;
  return typeof before === 'number' && before > 0 && metrics.views !== null && metrics.views < before;
}

function normalize(m: PostMetrics): Record<MetricKey, number | null> {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  return Object.fromEntries(METRIC_KEYS.map((k) => [k, n(m[k])])) as Record<MetricKey, number | null>;
}
