// Social scheduler engine — one tick per cron invocation, no durable
// workflow runtime. Every step is idempotent by construction:
//
//   • claimDuePosts() flips QUEUE → PROCESSING in a single UPDATE…RETURNING,
//     so two overlapping ticks can never claim the same row.
//   • postPending() is the only irreversible step and always returns
//     pendingData persisted BEFORE any further progress is trusted.
//   • checkPostStatus/finalizePost resume from pendingData and honor the
//     Postiz no-duplicate contract (probe first, publish last).
//
// Error handling map:
//   RefreshTokenError → refresh once, retry the step once, else fail the post
//   ReconnectError    → integration.markRefreshNeeded + fail the post
//   BadBodyError      → platform rejected the content → fail the post
//   anything else     → transient: keep/return the post to a resumable state

import { createRegistry, getProvider } from './registry.js';
import * as store from './store.js';
import { BadBodyError, ReconnectError, RefreshTokenError, isAuthFailure, isSubrequestLimit, isTransientError } from './errors.js';
import { mediaWithScrubbedUrl, nextScrubItem, scrubImageToR2, streamDelete, streamDownloadToR2, streamDownloadUrl, streamStatus, streamUpload } from './scrub.js';
import type { PendingCheck, ProviderPostContext, SocialConfig, SocialIntegrationRow, SocialPostRow } from './types.js';

export interface TickOptions {
  /** Max posts claimed per tick (subrequest/wall-clock budget guard). */
  batchLimit?: number;
  /** Max postPending attempts before a post is failed. */
  maxAttempts?: number;
  /** Max ticks a post may sit in PROCESSING (status polls + upload resumes)
   *  before it is failed — 120 ticks ≈ 2h at a 1-minute cron. */
  maxPendingTicks?: number;
  /** Test seam: fixed "now" (epoch seconds). */
  nowSeconds?: number;
}

export interface TickReport {
  claimed: number;
  published: number;
  errored: number;
  resumed: number;
  deferred: number;
  /** Posts that finished metadata scrubbing and re-entered the QUEUE. */
  scrubbed: number;
  failures: Array<{ postId: string; provider: string; error: string }>;
}

export interface RefreshReport {
  scanned: number;
  refreshed: number;
  failed: number;
  /** Failures that left the account untouched (not a credential problem). */
  transient?: number;
}

export async function socialEngineTick(cfg: SocialConfig, options: TickOptions = {}): Promise<TickReport> {
  const batchLimit = options.batchLimit ?? 8;
  const maxAttempts = options.maxAttempts ?? 8;
  const maxPendingTicks = options.maxPendingTicks ?? 120;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);

  const report: TickReport = { claimed: 0, published: 0, errored: 0, resumed: 0, deferred: 0, scrubbed: 0, failures: [] };

  // 1. Fresh posts: claim the due batch.
  const claimed = await store.claimDuePosts(batchLimit, now);
  report.claimed = claimed.length;
  for (const post of claimed) {
    const outcome = await startPost(registry, cfg, post, { maxAttempts, now });
    apply(report, outcome);
  }

  // 2. In-flight posts: advance the pending flow (status polls, resume
  //    uploads, publish containers). Bounded by the same batch budget.
  const inFlight = await store.processingPosts(batchLimit);
  for (const post of inFlight) {
    if (post.attempts > maxPendingTicks) {
      await store.markError(post.id, 'Processing timeout — the platform never confirmed the post');
      report.errored++;
      report.failures.push({ postId: post.id, provider: post.provider, error: 'processing timeout' });
      continue;
    }
    const outcome = await advancePost(registry, cfg, post, { now, maxAttempts });
    apply(report, outcome);
  }

  // 3. Metadata scrub: re-capture one media item per SCRUB post per tick
  //    (image re-encode CPU and Stream waits stay out of HTTP requests).
  report.scrubbed = await processScrubPosts(cfg, { limit: 3, maxAttempts, now });

  return report;
}

/** Drive the scrub pipeline. One item per post per tick: images re-encode
 *  immediately; videos walk upload → poll → download across ticks with the
 *  Stream uid parked in pending_data. An orphan sweep deletes Stream assets
 *  for posts stuck >2h so no billable minutes outlive the job. */
async function processScrubPosts(cfg: SocialConfig, limits: { limit: number; maxAttempts: number; now: number }): Promise<number> {
  const posts = await store.scrubPosts(limits.limit);
  let scrubbed = 0;

  for (const post of posts) {
    const media = safeParseArray(post.media);
    const pending = safeParse(post.pending_data) ?? {};
    const scrubState = (pending.scrub as { phase?: string; streamId?: string } | undefined) ?? {};

    // Orphan sweep: a Stream asset older than 2h is a stuck job — delete it
    // and fail the post so Stream minutes cannot leak forever.
    if (scrubState.streamId && limits.now - post.updated_at > 2 * 3600) {
      if (cfg.scrub) await streamDelete(cfg.scrub, scrubState.streamId);
      await store.markError(post.id, 'Metadata scrub timed out — the video could not be re-encoded in time. Try scheduling it again.');
      continue;
    }

    const item = nextScrubItem(media);
    if (!item) {
      await store.finishScrub(post.id, media);
      scrubbed++;
      continue;
    }

    const attempts = post.attempts + 1;
    try {
      if (item.item.type === 'image') {
        const url = await scrubImageToR2(item.item.url);
        const next = mediaWithScrubbedUrl(media, item.index, url);
        if (nextScrubItem(next)) await store.replacePostMedia(post.id, next);
        else {
          await store.finishScrub(post.id, next);
          scrubbed++;
        }
        continue;
      }

      // Video: Cloudflare Stream re-encode, one phase per tick.
      if (!cfg.scrub) {
        await store.markError(post.id, 'Metadata scrub needs Cloudflare Stream configured on the worker (CLOUDFLARE_STREAM_TOKEN).');
        continue;
      }

      if (scrubState.phase === 'download' && scrubState.streamId) {
        const url = await streamDownloadUrl(cfg.scrub, scrubState.streamId);
        if (!url) {
          await store.savePendingData(post.id, { ...pending, scrub: { phase: 'download', streamId: scrubState.streamId } }, attempts);
          continue;
        }
        const newUrl = await streamDownloadToR2(cfg.scrub, url);
        await streamDelete(cfg.scrub, scrubState.streamId); // no billable minutes linger
        const next = mediaWithScrubbedUrl(media, item.index, newUrl);
        if (nextScrubItem(next)) await store.replacePostMedia(post.id, next);
        else {
          await store.finishScrub(post.id, next);
          scrubbed++;
        }
        continue;
      }

      if (scrubState.phase === 'poll' && scrubState.streamId) {
        const state = await streamStatus(cfg.scrub, scrubState.streamId);
        if (state === 'ready') {
          await store.savePendingData(post.id, { ...pending, scrub: { phase: 'download', streamId: scrubState.streamId } }, attempts);
        } else if (state === 'error') {
          await streamDelete(cfg.scrub, scrubState.streamId);
          await store.markError(post.id, 'Stream could not re-encode the video — the file may be corrupt. Try re-uploading it.');
        } else {
          await store.savePendingData(post.id, { ...pending, scrub: { phase: 'poll', streamId: scrubState.streamId } }, attempts);
        }
        continue;
      }

      const streamId = await streamUpload(cfg.scrub, item.item.url);
      await store.savePendingData(post.id, { ...pending, scrub: { phase: 'poll', streamId } }, attempts);
    } catch (err) {
      if (attempts > limits.maxAttempts) {
        if (scrubState.streamId && cfg.scrub) await streamDelete(cfg.scrub, scrubState.streamId);
        await store.markError(post.id, `Metadata scrub failed repeatedly: ${(err as Error).message}`.slice(0, 500));
        continue;
      }
      // Transient: keep the phase, retry on a later tick.
      await store.savePendingData(post.id, { ...pending, scrub: { ...scrubState, phase: scrubState.phase ?? 'upload' } }, attempts);
    }
  }

  return scrubbed;
}

type Outcome = { kind: 'published' } | { kind: 'errored'; error: string } | { kind: 'resumed' } | { kind: 'deferred' };

function apply(report: TickReport, outcome: Outcome): void {
  switch (outcome.kind) {
    case 'published':
      report.published++;
      break;
    case 'errored':
      report.errored++;
      report.failures.push({ postId: '', provider: '', error: outcome.error });
      break;
    case 'resumed':
      report.resumed++;
      break;
    case 'deferred':
      report.deferred++;
      break;
  }
}

async function startPost(
  registry: ReturnType<typeof createRegistry>,
  cfg: SocialConfig,
  post: SocialPostRow,
  limits: { maxAttempts: number; now: number },
): Promise<Outcome> {
  const integration = await store.getIntegration(post.integration_id);
  if (!integration) {
    await store.markError(post.id, 'The connected account was removed before this post ran');
    return { kind: 'errored', error: 'integration missing' };
  }
  if (integration.refresh_needed) {
    await store.markError(post.id, 'The connected account needs to be re-authenticated');
    return { kind: 'errored', error: 'refresh needed' };
  }
  if (integration.disabled) {
    await store.markError(post.id, 'The connected account is disabled');
    return { kind: 'errored', error: 'integration disabled' };
  }

  const provider = getProvider(registry, post.provider);
  const details = postDetails(post);
  const validity = provider.checkValidity(details);
  if (validity !== true) {
    await store.markError(post.id, validity);
    return { kind: 'errored', error: validity };
  }

  const ctx = await contextFor(provider, cfg, post, integration, limits.now);
  if ('refreshFailure' in ctx) {
    return await handleProviderError(ctx.refreshFailure, { registry, cfg, post, integration, provider, limits });
  }
  if ('error' in ctx) {
    await store.markError(post.id, ctx.error);
    return { kind: 'errored', error: ctx.error };
  }

  try {
    const response = await provider.postPending(ctx);
    await store.savePendingData(post.id, response.pendingData, 1);
    return { kind: 'resumed' };
  } catch (err) {
    return await handleProviderError(err, { registry, cfg, post, integration, provider, limits });
  }
}

async function advancePost(
  registry: ReturnType<typeof createRegistry>,
  cfg: SocialConfig,
  post: SocialPostRow,
  limits: { now: number; maxAttempts: number },
): Promise<Outcome> {
  const integration = await store.getIntegration(post.integration_id);
  if (!integration || integration.refresh_needed || integration.disabled) {
    await store.markError(post.id, 'The connected account needs attention — reconnect it and post again');
    return { kind: 'errored', error: 'integration unavailable' };
  }

  const provider = getProvider(registry, post.provider);
  const pendingData = safeParse(post.pending_data);
  const attempts = post.attempts + 1;

  // Crash between claim and first save: nothing irreversible happened, so
  // start the upload from scratch on a later tick.
  if (!pendingData) {
    await store.releaseBackToQueue(post.id, '');
    return { kind: 'deferred' };
  }

  const ctx = await contextFor(provider, cfg, post, integration, limits.now, pendingData);
  if ('refreshFailure' in ctx) {
    return await handleProviderError(ctx.refreshFailure, { registry, cfg, post, integration, provider, limits, pendingData });
  }
  if ('error' in ctx) {
    await store.markError(post.id, ctx.error);
    return { kind: 'errored', error: ctx.error };
  }

  try {
    const check = await provider.checkPostStatus(ctx);

    if (isTerminal(check)) {
      await settle(post.id, check);
      return { kind: 'published' };
    }

    if (check.status === 'ready' && provider.finalizePost) {
      const finalized = await provider.finalizePost({ ...ctx, pendingData: check.pendingData });
      if (isTerminal(finalized)) {
        await settle(post.id, finalized);
        return { kind: 'published' };
      }
      // 'pending'/'ready' both mean "progress persisted, come back later".
      await store.savePendingData(post.id, finalized.pendingData, attempts);
      return { kind: 'resumed' };
    }

    await store.savePendingData(post.id, check.pendingData, attempts);
    return { kind: 'resumed' };
  } catch (err) {
    return await handleProviderError(err, { registry, cfg, post, integration, provider, limits, pendingData });
  }
}

type TerminalCheck = Extract<PendingCheck, { status: 'completed' | 'inbox' }>;

function isTerminal(check: PendingCheck): check is TerminalCheck {
  return check.status === 'completed' || check.status === 'inbox';
}

/** Write a terminal check to the row: live (PUBLISHED), or handed to the
 *  platform's inbox as a draft the user posts there. */
async function settle(postId: string, check: TerminalCheck): Promise<void> {
  if (check.status === 'completed') await store.markPublished(postId, check.postId, check.releaseUrl);
  else await store.markSentToInbox(postId, check.pendingData, check.releaseUrl);
}

/** Scope names from a platform 401 body like `Missing: ['boards:write']`. */
function missingScopes(detail: string | undefined): string[] | undefined {
  const list = detail?.match(/Missing:\s*\[([^\]]*)\]/)?.[1];
  const scopes = list?.match(/[A-Za-z_]+(?::[A-Za-z_]+)*/g);
  return scopes?.length ? scopes : undefined;
}

/** Refresh-then-retry-once, reconnect marking, or a definite failure. */
async function handleProviderError(
  err: unknown,
  ctx: {
    registry: ReturnType<typeof createRegistry>;
    cfg: SocialConfig;
    post: SocialPostRow;
    integration: SocialIntegrationRow;
    provider: ReturnType<typeof getProvider>;
    limits: { maxAttempts: number; now: number };
    pendingData?: Record<string, unknown>;
  },
): Promise<Outcome> {
  // A 401 that names the scopes the token lacks can never be fixed by a
  // refresh (a refreshed token carries the same grant): fail now and ask for a
  // reconnect instead of burning the attempt budget.
  const missing = err instanceof RefreshTokenError && !isTransientError(err) ? missingScopes(err.detail) : undefined;
  if (missing) {
    const message = `${ctx.provider.name} is missing the ${missing.join(', ')} permission. Reconnect ${ctx.provider.name} and approve it, then post again.`;
    console.warn(`[social] ${ctx.provider.identifier} post ${ctx.post.id} token lacks scope ${missing.join(', ')}: ${(err as RefreshTokenError).detail}`);
    await store.markIntegrationRefreshNeeded(ctx.integration.id, message);
    await store.markError(ctx.post.id, message);
    return { kind: 'errored', error: message };
  }

  if (err instanceof RefreshTokenError && !isTransientError(err) && ctx.integration.refresh_token) {
    let refreshed: Awaited<ReturnType<typeof ctx.provider.refreshToken>> | undefined;
    let refreshError: unknown;
    try {
      refreshed = await ctx.provider.refreshToken(ctx.cfg, ctx.integration.refresh_token);
    } catch (refreshErr) {
      refreshError = refreshErr;
    }
    if (refreshed) {
      await store.updateIntegrationTokens(
        ctx.integration.id,
        refreshed.accessToken,
        refreshed.refreshToken,
        ctx.limits.now + (refreshed.expiresIn ?? 0),
        refreshed,
      );
      // Token replaced — the next tick retries the step with the new token.
      // Count the round trip: a platform that keeps answering 401 to a fresh
      // token would otherwise loop here forever with the post stuck in
      // PROCESSING and no error shown.
      console.warn(`[social] ${ctx.provider.identifier} post ${ctx.post.id} unauthorized, token refreshed (attempt ${ctx.post.attempts + 1}): ${(err as RefreshTokenError).detail ?? err.message}`);
      if (ctx.post.attempts + 1 > ctx.limits.maxAttempts) {
        const message = `${ctx.provider.name} kept rejecting the request as unauthorized even with a freshly refreshed token. Reconnect the account or check the app's API access level, then post again.`;
        await store.markError(ctx.post.id, message);
        return { kind: 'errored', error: message };
      }
      if (ctx.pendingData) await store.savePendingData(ctx.post.id, ctx.pendingData, ctx.post.attempts + 1);
      else await store.saveAttempts(ctx.post.id, ctx.post.attempts + 1);
      return { kind: 'deferred' };
    }
    if (isAuthFailure(refreshError)) {
      await store.markIntegrationRefreshNeeded(ctx.integration.id, 'Token refresh failed — please reconnect this account');
      await store.markError(ctx.post.id, 'The connected account needs to be re-authenticated');
      return { kind: 'errored', error: 'refresh failed' };
    }
    // The refresh failed for a reason that says nothing about the grant
    // (network, 5xx, subrequest cap): keep the account usable, retry below.
    err = refreshError;
  }

  if (err instanceof ReconnectError && !isTransientError(err)) {
    await store.markIntegrationRefreshNeeded(ctx.integration.id, err.message);
    await store.markError(ctx.post.id, err.message);
    return { kind: 'errored', error: err.message };
  }

  if (err instanceof BadBodyError && !isTransientError(err)) {
    console.warn(`[social] ${ctx.provider.identifier} post ${ctx.post.id} rejected: ${err.detail ?? err.message}`);
    await store.markError(ctx.post.id, err.message);
    return { kind: 'errored', error: err.message };
  }

  // Transient (network, unknown platform 5xx shape): keep the post alive —
  // with pendingData intact if the step already produced some — and retry on
  // a later tick until the attempt budget runs out.
  if (ctx.post.attempts + 1 > ctx.limits.maxAttempts) {
    const message = `Repeated failures: ${(err as Error).message}`.slice(0, 500);
    await store.markError(ctx.post.id, message);
    return { kind: 'errored', error: message };
  }

  if (ctx.pendingData) {
    await store.savePendingData(ctx.post.id, ctx.pendingData, ctx.post.attempts + 1);
    return { kind: 'deferred' };
  }
  // Count it: the claim does not, so a start that never succeeds would
  // otherwise go back to QUEUE on every tick forever.
  await store.saveAttempts(ctx.post.id, ctx.post.attempts + 1);
  await store.releaseBackToQueue(ctx.post.id, (err as Error).message);
  return { kind: 'deferred' };
}

/** Build the provider context, refreshing a token that expires within the
 *  next 10 minutes first (TikTok ~24h tokens, YouTube ~1h tokens). */
async function contextFor(
  provider: ReturnType<typeof getProvider>,
  cfg: SocialConfig,
  post: SocialPostRow,
  integration: SocialIntegrationRow,
  now: number,
  pendingData?: Record<string, unknown>,
): Promise<ProviderPostContext | { error: string } | { refreshFailure: unknown }> {
  let token = integration.token;

  const expiresSoon = integration.token_expires_at !== null && integration.token_expires_at <= now + 600;
  if (expiresSoon && integration.refresh_token) {
    try {
      const refreshed = await provider.refreshToken(cfg, integration.refresh_token);
      token = refreshed.accessToken;
      await store.updateIntegrationTokens(integration.id, token, refreshed.refreshToken, now + (refreshed.expiresIn ?? 0), refreshed);
    } catch (err) {
      // Only a definite credential failure fails the post as "re-authenticate";
      // anything else (network, 5xx, subrequest cap) is retried on a later tick.
      if (isAuthFailure(err)) return { error: 'The connected account needs to be re-authenticated' };
      return { refreshFailure: err };
    }
  }

  let settings: Record<string, unknown> = {};
  try {
    settings = post.settings ? (JSON.parse(post.settings) as Record<string, unknown>) : {};
  } catch {
    settings = {};
  }

  return {
    token,
    post: { id: post.id, message: post.content, settings, media: safeParseArray(post.media) },
    integration: { internalId: integration.internal_id, profile: integration.profile ?? '' },
    pendingData,
  };
}

function postDetails(post: SocialPostRow) {
  return {
    message: post.content,
    settings: safeParse(post.settings) ?? {},
    media: safeParseArray(post.media),
  };
}

function safeParse(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function safeParseArray(raw: string | null): Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Array<{ type: 'image' | 'video'; url: string; alt?: string; thumbnail?: string }>;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ── daily token refresh scan ────────────────────────────────────────────────

export async function socialRefreshScan(
  cfg: SocialConfig,
  options: { nowSeconds?: number; limit?: number } = {},
): Promise<RefreshReport> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const registry = createRegistry(cfg);
  const due = await store.integrationsDueForRefresh(options.limit ?? 25, now);

  const report: RefreshReport = { scanned: due.length, refreshed: 0, failed: 0 };
  for (const integration of due) {
    const provider = getProvider(registry, integration.provider);
    try {
      const refreshed = await provider.refreshToken(cfg, integration.refresh_token!);
      await store.updateIntegrationTokens(integration.id, refreshed.accessToken, refreshed.refreshToken, now + (refreshed.expiresIn ?? 0), refreshed);
      report.refreshed++;
    } catch (err) {
      report.failed++;
      if (isAuthFailure(err)) {
        await store.markIntegrationRefreshNeeded(integration.id, (err as Error).message || 'Token refresh failed — please reconnect');
        continue;
      }
      // Network / 5xx / subrequest cap / bad app config: the grant may be
      // fine, so leave the account usable — it is still due on the next tick.
      report.transient = (report.transient ?? 0) + 1;
      console.warn(`[social] refresh deferred for ${integration.provider}: ${(err as Error).message}`);
      // Past the invocation's fetch cap every further call fails the same
      // way; stop and let the next tick (a fresh invocation) continue.
      if (isSubrequestLimit(err)) break;
    }
  }
  return report;
}
