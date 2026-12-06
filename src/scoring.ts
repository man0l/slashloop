import { db } from './db.js';
import { D1_PARAM_CHUNK, chunked, dbDialect, rawBatch, type RawStatement } from './store.js';
import { subHours } from 'date-fns';
import { enqueueRefreshJob, outstandingJobForSource } from './lib/jobs.js';
import { controlEnabled } from './lib/worker-control.js';
import { CREDIT_COSTS, creditBalance } from './lib/credits.js';
import { errorMessage } from './lib/error-detail.js';
import { retryTransientD1 } from './lib/retry-d1.js';
import { TRIAL_RAW_MARK } from './normalizers.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ScoreResult {
  videoId: string;
  outlierScore: number;
  scoreType: 'actual' | 'estimated' | 'too_fresh';
  explanation: string;
}

export interface BaselineResult {
  creatorHandle: string;
  platform: string;
  medianViews: number;
  sampleSize: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return n.toLocaleString();
}

/** What a video is ranked on. Views, unless Instagram hid them (SLA-1850). */
export type ScoreMetric = 'views' | 'likes';

/**
 * Logged out, Instagram serves no view count for a Reel that is only on the
 * profile grid (src/lib/scrapers/instagram-web.ts), so it is stored with
 * views 0 and its real likes. No Reel has likes without a play, so that pair
 * reads as "views unknown", and a creator with any such Reel is ranked on
 * likes: a median mixing the two would mean nothing.
 */
export function viewsUnknown(v: { platform: string; views: number; likes: number }): boolean {
  return v.platform === 'reels' && v.views === 0 && v.likes > 0;
}

/** Baseline floors. At a ~5% like rate, 25 likes sits level with 500 views. */
const METRIC_FLOOR: Record<ScoreMetric, number> = { views: 500, likes: 25 };

/** Trial Reels never enter a baseline or a score (src/normalizers.ts trial). */
const NOT_TRIAL = { NOT: { rawJson: { contains: TRIAL_RAW_MARK } } };

export function isTooFresh(postedAt: Date): boolean {
  const cutoff = subHours(new Date(), 48);
  return new Date(postedAt) > cutoff;
}

function trimmedMedian(values: number[], floor = METRIC_FLOOR.views): number {
  if (values.length === 0) return floor;
  if (values.length <= 2) {
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.max(floor, avg);
  }

  // Drop top and bottom 10%
  const dropCount = Math.max(1, Math.floor(values.length * 0.1));
  const sorted = [...values].sort((a, b) => a - b);
  const trimmed = sorted.slice(dropCount, sorted.length - dropCount);

  if (trimmed.length === 0) return Math.max(floor, sorted[Math.floor(sorted.length / 2)]);

  const mid = Math.floor(trimmed.length / 2);
  const median = trimmed.length % 2 !== 0
    ? trimmed[mid]
    : (trimmed[mid - 1] + trimmed[mid]) / 2;

  return Math.max(floor, median);
}

// ---------------------------------------------------------------------------
// D1 bulk upserts — one INSERT..ON CONFLICT..DO UPDATE per chunk instead of
// one Prisma upsert per row (rawBatch throws on Postgres; every call site is
// dialect-branched, exactly like src/lib/credits.ts).
//
// D1 caps bound parameters per query at ~100 (store.ts D1_PARAM_CHUNK), so a
// chunk is D1_PARAM_CHUNK / params-per-row — NOT D1_PARAM_CHUNK rows — and
// each chunk goes out as its own rawBatch statement.
// ---------------------------------------------------------------------------

/** Score upsert binds videoId, outlierScore, scoreType, explanation, scoredAt. */
const SCORE_ROWS_PER_STATEMENT = Math.floor(D1_PARAM_CHUNK / 5); // 18 rows × 5 params = 90
/** Baseline upsert binds id, creatorHandle, platform, medianViews, sampleSize, computedAt.
 *  Prisma `@default(uuid())` is client-side only — raw INSERT must supply id. */
const BASELINE_ROWS_PER_STATEMENT = Math.floor(D1_PARAM_CHUNK / 6); // 15 rows × 6 params = 90

async function upsertScoresSqlite(results: ScoreResult[]): Promise<void> {
  const scoredAt = new Date();
  for (let i = 0; i < results.length; i += SCORE_ROWS_PER_STATEMENT) {
    const chunk = results.slice(i, i + SCORE_ROWS_PER_STATEMENT);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (const r of chunk) {
      placeholders.push('(?, ?, ?, ?, ?)');
      params.push(r.videoId, r.outlierScore, r.scoreType, r.explanation, scoredAt);
    }
    const stmt: RawStatement = {
      sql: `INSERT INTO "Score" ("videoId", "outlierScore", "scoreType", "explanation", "scoredAt")
            VALUES ${placeholders.join(', ')}
            ON CONFLICT ("videoId") DO UPDATE SET
              "outlierScore" = excluded."outlierScore",
              "scoreType" = excluded."scoreType",
              "explanation" = excluded."explanation",
              "scoredAt" = excluded."scoredAt"`,
      params,
    };
    await rawBatch([stmt]);
  }
}

async function upsertBaselinesSqlite(
  entries: Array<{ creatorHandle: string; platform: string; medianViews: number; sampleSize: number }>,
): Promise<void> {
  const computedAt = new Date();
  for (let i = 0; i < entries.length; i += BASELINE_ROWS_PER_STATEMENT) {
    const chunk = entries.slice(i, i + BASELINE_ROWS_PER_STATEMENT);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (const e of chunk) {
      placeholders.push('(?, ?, ?, ?, ?, ?)');
      params.push(crypto.randomUUID(), e.creatorHandle, e.platform, e.medianViews, e.sampleSize, computedAt);
    }
    const stmt: RawStatement = {
      sql: `INSERT INTO "Baseline" ("id", "creatorHandle", "platform", "medianViews", "sampleSize", "computedAt")
            VALUES ${placeholders.join(', ')}
            ON CONFLICT ("creatorHandle", "platform") DO UPDATE SET
              "medianViews" = excluded."medianViews",
              "sampleSize" = excluded."sampleSize",
              "computedAt" = excluded."computedAt"`,
      params,
    };
    await rawBatch([stmt]);
  }
}

// ---------------------------------------------------------------------------
// Skip-unchanged score writes
//
// D1 write budget: re-scoring a source re-stamped EVERY Score row even when
// nothing had changed (scoredAt always moves, so ON CONFLICT always rewrites).
// Measured 2026-09-16: Score upserts were 40.7k of 75.3k rows written that
// day — 54% of the Workers Free daily cap — mostly repeat rescores of
// unchanged sources. Diffing against the stored triple first turns those
// into no-ops; scoredAt then keeps its meaning "when the score last CHANGED",
// which is also the right semantics for anything judging score freshness.
// ---------------------------------------------------------------------------

/** The subset of a Score row that determines whether a rewrite is needed. */
export type StoredScore = Pick<ScoreResult, 'videoId' | 'outlierScore' | 'scoreType' | 'explanation'>;

/** Rows whose (score, type, explanation) differ from what is already stored. */
export function pickChangedScores(
  results: ScoreResult[],
  stored: StoredScore[],
): ScoreResult[] {
  const byVideo = new Map(stored.map((s) => [s.videoId, s]));
  return results.filter((r) => {
    const prev = byVideo.get(r.videoId);
    return !prev
      || prev.outlierScore !== r.outlierScore
      || prev.scoreType !== r.scoreType
      || prev.explanation !== r.explanation;
  });
}

/** Current scores for these videos (chunked — D1 caps bound parameters). */
async function loadStoredScores(videoIds: string[]): Promise<StoredScore[]> {
  const rows: StoredScore[] = [];
  await chunked(videoIds, async (chunk) => {
    const part = await db.score.findMany({
      where: { videoId: { in: chunk } },
      select: { videoId: true, outlierScore: true, scoreType: true, explanation: true },
    });
    // scoreType is a plain column; only the three literals below are written.
    rows.push(...part.map((r) => ({ ...r, scoreType: r.scoreType as ScoreResult['scoreType'] })));
  });
  return rows;
}

// ---------------------------------------------------------------------------
// computeCreatorBaseline
// ---------------------------------------------------------------------------

export async function computeCreatorBaseline(
  creatorHandle: string,
  platform: string,
  candidateVideoId?: string,
  candidatePostedAt?: Date,
): Promise<BaselineResult> {
  // Fetch videos for this creator on this platform, ordered by postedAt desc
  const where: any = {
    creatorHandle,
    platform,
    ...NOT_TRIAL,
  };

  const videos = await db.video.findMany({
    where,
    orderBy: { postedAt: 'desc' },
    select: { id: true, postedAt: true, views: true },
    take: 30, // fetch more than 20 to have room after filtering
  });

  // Exclude the candidate video itself
  let candidateVideos = videos;
  if (candidateVideoId && candidatePostedAt) {
    candidateVideos = videos.filter(v => {
      if (v.id === candidateVideoId) return false;
      // Only use videos posted before the candidate
      return new Date(v.postedAt) < new Date(candidatePostedAt);
    });
  }

  // Take last 20 (most recent before candidate)
  const sample = candidateVideos.slice(0, 20);
  const viewCounts = sample.map(v => v.views);

  const medianViews = trimmedMedian(viewCounts);

  // Upsert baseline
  await db.baseline.upsert({
    where: {
      creatorHandle_platform: { creatorHandle, platform },
    },
    create: {
      creatorHandle,
      platform,
      medianViews,
      sampleSize: viewCounts.length,
    },
    update: {
      medianViews,
      sampleSize: viewCounts.length,
      computedAt: new Date(),
    },
  });

  return {
    creatorHandle,
    platform,
    medianViews,
    sampleSize: viewCounts.length,
  };
}

// ---------------------------------------------------------------------------
// computeSearchBatchBaseline
// ---------------------------------------------------------------------------

export function computeSearchBatchBaseline(views: number[], floor = METRIC_FLOOR.views): number {
  if (views.length === 0) return floor;
  const sorted = [...views].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.max(floor, median);
}

// ---------------------------------------------------------------------------
// computeCreatorBaselinesBatch — one query for many creators
// ---------------------------------------------------------------------------

// Fetches cross-source history for a set of (handle, platform) pairs in a
// SINGLE query and computes each creator's trimmed median in memory. Replaces
// the old per-creator computeCreatorBaseline loop, which fired 2 DB round-trips
// per creator (~80 sequential queries for a 40-creator hashtag source) — slow
// and pooler-hostile (the Supabase pooler resets idle connections mid-batch).
export async function computeCreatorBaselinesBatch(
  creators: { handle: string; platform: string }[],
): Promise<Map<string, { medianViews: number; sampleSize: number; metric?: ScoreMetric }>> {
  // `medianViews` is a median of likes when `metric` is 'likes'.
  const result = new Map<string, { medianViews: number; sampleSize: number; metric?: ScoreMetric }>();
  if (creators.length === 0) return result;

  const handles = [...new Set(creators.map(c => c.handle))];
  const platforms = [...new Set(creators.map(c => c.platform))];

  // Chunked: D1 caps bound parameters at ~100 and a big refresh can hold
  // up to videoLimit (200) distinct creators.
  const rows: Array<{ creatorHandle: string; platform: string; views: number; likes: number; postedAt: Date }> = [];
  await chunked(handles, async (chunk) => {
    const part = await db.video.findMany({
      where: { creatorHandle: { in: chunk }, platform: { in: platforms }, ...NOT_TRIAL },
      select: { creatorHandle: true, platform: true, views: true, likes: true, postedAt: true },
    });
    rows.push(...part);
  });

  const groups = new Map<string, { handle: string; platform: string; vids: typeof rows }>();
  for (const r of rows) {
    const key = `${r.creatorHandle}__${r.platform}`;
    if (!groups.has(key)) groups.set(key, { handle: r.creatorHandle, platform: r.platform, vids: [] });
    groups.get(key)!.vids.push(r);
  }

  const persisted: Array<{ creatorHandle: string; platform: string; medianViews: number; sampleSize: number }> = [];
  for (const [, g] of groups) {
    g.vids.sort((a, b) => +b.postedAt - +a.postedAt);
    const sample = g.vids.slice(0, 20); // last 20 by recency
    if (sample.some(viewsUnknown)) {
      // Ranked on likes. Not persisted: Baseline.medianViews is shown to
      // users as a view count.
      const likes = sample.map(v => v.likes).filter(n => n > 0);
      result.set(`${g.handle}__${g.platform}`, {
        medianViews: trimmedMedian(likes, METRIC_FLOOR.likes), sampleSize: likes.length, metric: 'likes',
      });
      continue;
    }
    const medianViews = trimmedMedian(sample.map(v => v.views));
    result.set(`${g.handle}__${g.platform}`, { medianViews, sampleSize: sample.length });
    persisted.push({ creatorHandle: g.handle, platform: g.platform, medianViews, sampleSize: sample.length });
  }

  // Persist baselines (best-effort — scoring uses the returned median). The
  // upsert is free on failures here on purpose: a baseline write must never
  // fail a rescore that already has the median in memory.
  if (persisted.length > 0) {
    if (dbDialect() === 'sqlite') {
      // D1 bulk upsert: ~N/15 chunky INSERT..ON CONFLICT statements instead of
      // one baseline.upsert per creator group (a 200-creator hashtag scrape
      // fired 200 sequential upserts against the single D1 writer).
      try {
        await upsertBaselinesSqlite(persisted);
      } catch {
        // best-effort
      }
    } else {
      for (const e of persisted) {
        try {
          await db.baseline.upsert({
            where: { creatorHandle_platform: { creatorHandle: e.creatorHandle, platform: e.platform } },
            create: { creatorHandle: e.creatorHandle, platform: e.platform, medianViews: e.medianViews, sampleSize: e.sampleSize },
            update: { medianViews: e.medianViews, sampleSize: e.sampleSize, computedAt: new Date() },
          });
        } catch {
          // best-effort
        }
      }
    }
  }

  // Ensure every requested creator has an entry (floor 500, sampleSize 0).
  for (const c of creators) {
    const key = `${c.handle}__${c.platform}`;
    if (!result.has(key)) result.set(key, { medianViews: 500, sampleSize: 0 });
  }

  return result;
}

// ---------------------------------------------------------------------------
// scoreVideo
// ---------------------------------------------------------------------------

/**
 * Reach relative to the creator's own audience, below which an `estimated`
 * score should not be presented as a breakout.
 *
 * A video that reaches fewer people than the creator has followers has, by
 * definition, under-performed for that creator — whatever it looks like against
 * a hashtag median. Measured against four paid verifications: the three
 * creators above this line all held up when re-scored against their own median
 * (510→563x, 273→295x, 169→167x); the one below it collapsed from 438x to 1.3x.
 * @mikaylanogueira has 17.4M followers and that video reached 5.7M — utterly
 * normal for her, and the product was calling it a 438x OUTLIER.
 */
const UNDER_REACH_RATIO = 1;

export function scoreVideo(
  videoId: string,
  views: number,
  baseline: number,
  scoreType: 'actual' | 'estimated',
  /**
   * Creator follower count, when known. Already on every Video row, so this
   * confidence check costs nothing — no extra query, no scrape, no credits.
   */
  creatorFollowers?: number | null,
  /** 'likes': `views` and `baseline` are like counts (see viewsUnknown). */
  metric: ScoreMetric = 'views',
): ScoreResult {
  const outlierScore = Math.round((views / baseline) * 10) / 10;
  const formattedViews = formatNumber(views);
  const formattedBaseline = `${formatNumber(baseline)}${metric === 'likes' ? ' likes' : ''}`;
  const unit = ` ${metric}`;

  let explanation: string;
  if (scoreType === 'actual') {
    if (outlierScore >= 5) {
      explanation = `🚀 OUTLIER — ${formattedViews}${unit} vs. this creator's typical ~${formattedBaseline} — ${outlierScore}x their normal performance`;
    } else if (outlierScore >= 2) {
      explanation = `📈 Above average — ${formattedViews}${unit} vs. this creator's typical ~${formattedBaseline} — ${outlierScore}x their normal performance`;
    } else if (outlierScore >= 1) {
      explanation = `📊 Normal range — ${formattedViews}${unit} vs. this creator's typical ~${formattedBaseline} — ${outlierScore}x their normal performance`;
    } else {
      explanation = `📉 Below average — ${formattedViews}${unit} vs. this creator's typical ~${formattedBaseline} — ${outlierScore}x their normal performance`;
    }
  } else {
    // baseline here is the source/batch median (see batchScoreVideos), not the
    // creator's own single video — otherwise every one-off scrape scores ~1.0x.
    //
    // The confidence check below is the difference between a useful number and
    // a misleading one. An estimated score compares a video to its SOURCE, so a
    // large account posting normally into a niche hashtag scores in the
    // hundreds. Presenting that with the same 🚀 language as a real breakout is
    // how the product ended up ranking a 1.3x video second overall.
    // Reach needs views; a like count says nothing about it.
    const ratio = metric === 'views' && creatorFollowers && creatorFollowers > 0 ? views / creatorFollowers : null;

    if (ratio !== null && ratio < UNDER_REACH_RATIO) {
      explanation =
        `⚠️ Unverified — ${formattedViews}${unit} is ${outlierScore}x this source's median of `
        + `~${formattedBaseline}, but this creator has ${formatNumber(creatorFollowers!)} followers, so the `
        + `video reached FEWER people than follow them. That is normal performance for an account this size, `
        + `not a breakout — the high multiple reflects the hashtag being small. `
        + `Treat with suspicion; deepen_baselines can confirm against their own median.`;
    } else {
      const reach = ratio !== null ? ` (reached ${Math.round(ratio * 10) / 10}x their follower count)` : '';
      explanation =
        `📊 Estimated score — ${formattedViews}${unit} vs. this source's median of ~${formattedBaseline} — `
        + `${outlierScore}x (limited creator history)${reach}`;
    }
  }

  return { videoId, outlierScore, scoreType, explanation };
}

// ---------------------------------------------------------------------------
// batchScoreVideos — score all videos for a source
// ---------------------------------------------------------------------------

/**
 * Minimum creator-history sample size before we trust a per-creator baseline.
 * Below this, views/creatorMedian collapses to ~1.0x for one-off hashtag hits
 * (baseline ≈ the video itself). We fall back to the source batch median so
 * discovery scrapes still surface true niche outliers.
 */
export const CREATOR_BASELINE_MIN_SAMPLE = 5;

/**
 * Cap on distinct (creator, platform, workspace) groups considered per call,
 * and how long this pass may run before ceding the rest of the worker's time
 * budget to the primary fetch/analyze/rescore/refresh queues that run after
 * it (see src/worker/index.ts) — a real scrape can take 10-30s, so both stay
 * small. Any groups left over are picked up on the next minute's drain; a
 * video only ever needs this once (its scoreType leaves 'too_fresh' for good
 * the moment it's rescored), so a shallow per-minute pass still clears a
 * backlog quickly without risking the invocation.
 */
const RESCORE_STALE_GROUP_CAP = 20;
const RESCRAPE_STALE_MAX_DURATION_MS = 15_000;

/** Small, bounded top-up scrape per stale creator — enough to pick up their
 *  latest stats without pulling a whole source's full (possibly much
 *  larger) videoLimit. */
const STALE_RESCRAPE_LIMIT = 5;

/**
 * Skip paying for another rescrape if this creator's baseline was already
 * refreshed within this window — most often because an earlier stale video
 * of theirs (this pass or an adjacent minute's) already paid for one. Keeps
 * "don't scrape the same creator's 5 videos over and over" true even under a
 * burst of several videos from the same creator going stale close together.
 */
export const BASELINE_RESCRAPE_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6h

/**
 * Don't re-mint a refresh this source was already charged for inside the
 * window — REGARDLESS of how the previous attempt ended.
 *
 * The failure this closes (SLA-140): the baseline cooldown above only fires
 * when a scoring pass touched `Baseline.computedAt`, and `recentRefreshFailure`
 * only fired on a terminally *failed* job. A refresh that runs to `done` but
 * leaves the stale video at `too_fresh` satisfies neither — no baseline touch,
 * no failure — so every sweep re-bought the same 5-video creator scrape.
 * Measured on production 2026-10-02: @barret.pslgod enqueued at 10:11, 10:21,
 * 10:32, 10:43, 10:53, 11:04, 11:15, 11:25, 11:36, 11:48, 11:59 UTC, every
 * sweep `rescored=0`, paid Apify/proxy credits burned each cycle.
 *
 * An ATTEMPT is the right currency because the money is spent at enqueue, not
 * at success. On a hit we fall back to the free recompute, so the video still
 * leaves `too_fresh` (on stored views) instead of sitting on the placeholder.
 * 6h matches the baseline cooldown and caps one source at 4 paid attempts a
 * day whatever the sweep cadence.
 */
export const RECENT_REFRESH_ATTEMPT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6h

/**
 * Videos posted under 48h ago are scored 'too_fresh' with outlierScore 0.
 * Once 48h passes they're eligible for a real score, but a video's own
 * `views` column is frozen at whatever it was when first scraped — almost
 * certainly still tiny, since it was captured while under 48h old. Recomputing
 * from that stale number alone (an earlier version of this function) cleared
 * the 0x placeholder but didn't reflect the video's actual current
 * performance.
 *
 * So this spends real scrape credits to re-fetch current stats before
 * rescoring — but scoped to the video's CREATOR, not the source that
 * originally discovered it. Outlier scoring compares a video to its
 * creator's own baseline (computeCreatorBaseline), built from that
 * creator's videos across every source that has ever found them. Re-running
 * a hashtag/keyword source's own query again mostly surfaces a different
 * set of creators each time and rarely re-includes the specific stale
 * video at all — a creator-scoped scrape (refresh job payload
 * sourceTypeOverride/queryOverride) targets the actual person the score is
 * measured against, regardless of which source's bookkeeping the resulting
 * rows are attributed to.
 *
 * The scrape itself is a `refresh` job so the dedicated scraper worker
 * (SCRAPER_PROVIDER=proxy) owns it. This function only decides WHO to
 * queue. Running runRefresh inline here used to scrape from whichever
 * process called it (the rescore/maintenance worker), which did not have
 * the proxy provider set and fell through to Apify.
 *
 * Grouped by (creatorHandle, platform, workspaceId) — the same creator can
 * be stale in more than one source within a workspace (dedupe to one scrape
 * covering all of them), and billing must still land on each source's own
 * workspace, so a creator stale in two different workspaces is two separate
 * groups. Runs unattended, across every workspace, on the existing
 * per-minute worker drain — no user action required and no confirmation
 * prompt, since it is inherently self-limiting (each video only ever needs
 * this once). Each workspace's own credit balance and the platform-wide
 * Apify spend cap are still enforced exactly as any other refresh would be,
 * so a workspace that's out of credits is skipped rather than blocked or
 * billed regardless — see runRefresh's InsufficientCreditsError /
 * cap_breached refusal paths.
 *
 * Falls back to the old free recompute-from-stored-views behaviour whenever
 * the rescrape itself is refused or fails, so a video still isn't stuck
 * showing the placeholder even when it can't be paid for right now.
 *
 * And when we already paid inside RECENT_REFRESH_ATTEMPT_COOLDOWN_MS (SLA-140):
 * a refresh that completes without clearing the stale score used to be
 * re-bought by every sweep forever, because the baseline cooldown needs a
 * scoring pass to fire and the old failure guard only saw terminally `failed`
 * jobs. Suppressing the repeat buy is the spend bound; the free recompute is
 * what actually clears the placeholder.
 */
export async function rescoreStaleTooFresh(): Promise<{
  creatorsRescraped: number;
  sourcesRescoredOnly: number;
  /**
   * Enqueues that resolved to an EXISTING job instead of creating one. Never
   * counted as work queued — before SLA-329 this is exactly what a permanently
   * deduping key looked like from here: "queued creator scrape" logged every
   * 10 minutes while nothing ran.
   */
  creatorsDeduped: number;
  /**
   * The subset of `creatorsDeduped` whose holder was already TERMINAL (SLA-141).
   * A dedupe onto `queued`/`running` is healthy — that work IS in flight. A
   * dedupe onto `done`/`failed`/`cancelled` means the publish created nothing
   * and nothing is queued either, which after SLA-329's release-on-terminal is
   * an anomaly, not a routine outcome. Split out because a climbing in-flight
   * count is normal traffic and a climbing terminal count is the four-day
   * silent stall repeating.
   */
  creatorsDedupedTerminal: number;
  /**
   * Groups whose paid rescrape was suppressed because this source already
   * attempted a refresh inside RECENT_REFRESH_ATTEMPT_COOLDOWN_MS (SLA-140).
   *
   * Reported as its own counter, not folded into `creatorsDeduped`: the two
   * mean opposite things. A dedupe means the publish created no work while
   * work was believed to be in flight; this means we deliberately declined to
   * pay again and ran the free recompute instead. Each one is a sweep that used
   * to spend Apify/proxy credits re-buying a scrape it had already paid for,
   * which is exactly the loop that logged only "queued creator scrape" for a
   * day while `rescored=0`.
   */
  creatorsAttemptCooldown: number;
}> {
  // Kill switch (Phase 4): park the periodic rescrape without a redeploy.
  // Fail-open — a control-plane error keeps the old behaviour.
  try {
    if (!(await controlEnabled('stale_rescrape.enabled'))) {
      return { creatorsRescraped: 0, sourcesRescoredOnly: 0, creatorsDeduped: 0, creatorsDedupedTerminal: 0, creatorsAttemptCooldown: 0 };
    }
  } catch {
    // Fall through to the sweep.
  }
  const startedAt = Date.now();
  const cutoff = subHours(new Date(), 48);
  // A transient D1/edge blip on this first read used to abort the ENTIRE sweep
  // for the round (every group skipped). Retry the transient case; a permanent
  // failure still throws to the worker's catch. SLA-386.
  const stale = await retryTransientD1(() => db.video.findMany({
    where: { postedAt: { lte: cutoff }, score: { is: { scoreType: 'too_fresh' } } },
    select: { creatorHandle: true, platform: true, sourceId: true, postedAt: true, source: { select: { workspaceId: true } } },
    // Cast a wider net than the group cap below — many stale videos collapse
    // into few distinct creators, so scanning more rows costs nothing extra
    // (one indexed query) but yields a fuller, more useful set of groups.
    take: RESCORE_STALE_GROUP_CAP * 5,
  }));

  const groups = new Map<string, { creatorHandle: string; platform: string; workspaceId: string; sourceId: string; latestStalePostedAt: Date }>();
  for (const v of stale) {
    if (!v.source) continue;
    const key = `${v.creatorHandle}__${v.platform}__${v.source.workspaceId}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        creatorHandle: v.creatorHandle,
        platform: v.platform,
        workspaceId: v.source.workspaceId,
        // Any one of the creator's stale videos' sources works as the
        // record-keeping home for whatever this scrape finds/updates.
        sourceId: v.sourceId,
        latestStalePostedAt: v.postedAt,
      });
    } else if (v.postedAt > existing.latestStalePostedAt) {
      existing.latestStalePostedAt = v.postedAt;
    }
  }

  let creatorsRescraped = 0;
  let sourcesRescoredOnly = 0;
  let creatorsDeduped = 0;
  let creatorsDedupedTerminal = 0;
  let creatorsAttemptCooldown = 0;

  // A workspace that cannot cover the pre-auth must not have refresh jobs
  // enqueued for it. Every such job is claimed, refused by debitCredits, and
  // failed within seconds — and this sweep reruns every few minutes from two
  // workers, so one out-of-credit workspace with stale videos minted that
  // claim/refuse/fail churn forever (the videos stay too_fresh, since only a
  // landed rescrape re-scores them). Degrade to the free recompute instead; a
  // top-up or plan reset re-arms the rescrape on a later sweep.
  const staleRescrapeCost = Math.ceil(CREDIT_COSTS.refreshSourcePerVideo * STALE_RESCRAPE_LIMIT);
  // One balance read per workspace per sweep — a burst of stale videos from
  // one workspace collapses into many groups that all share its balance.
  const balanceByWorkspace = new Map<string, number>();
  const workspaceCanAfford = async (workspaceId: string): Promise<boolean> => {
    const cached = balanceByWorkspace.get(workspaceId);
    if (cached !== undefined) return cached >= staleRescrapeCost;
    // A failed balance read counts as cannot-pay: enqueueing blind is the
    // churn this gate exists to stop, and the next sweep retries the read.
    // A TRANSIENT D1 blip is retried first, though — before this, a
    // DriverAdapterError burst was swallowed here verbatim (surfacing only as
    // the adapter's own `Error in performIO` console.error) while an
    // affordable workspace was downgraded to the stale free recompute.
    // SLA-386.
    const total = await retryTransientD1(() => creditBalance(workspaceId).then((b) => b.total)).catch(() => -1);
    balanceByWorkspace.set(workspaceId, total);
    return total >= staleRescrapeCost;
  };

  for (const { creatorHandle, platform, workspaceId, sourceId, latestStalePostedAt } of [...groups.values()].slice(0, RESCORE_STALE_GROUP_CAP)) {
    // Leave whatever's left for the next minute's drain rather than risking
    // this invocation's budget — the primary job queues still run after this.
    if (Date.now() - startedAt > RESCRAPE_STALE_MAX_DURATION_MS) break;

    if (!(await workspaceCanAfford(workspaceId))) {
      await batchScoreVideos(sourceId).catch((err) => {
        console.warn(`[scoring] fallback rescore failed for source ${sourceId}: ${errorMessage(err)}`);
      });
      sourcesRescoredOnly++;
      continue;
    }

    // Don't pay to re-scrape a creator whose baseline was refreshed recently
    // — likely by this same pass, for a different stale video of theirs.
    // Baseline.computedAt already exists and is touched by every scoring
    // pass (computeCreatorBaselinesBatch), so it doubles as "how fresh is
    // what we already have" with no new table needed.
    //
    // Time alone isn't enough, though: a creator who posts frequently can
    // have a brand new video the last rescrape never saw, even minutes
    // later — "posted after our last real check" always overrides the
    // cooldown, because the point of rescraping is specifically to pick up
    // content we don't have yet, and computedAt only proves we checked
    // BEFORE that video existed, not that we've seen it.
    const baseline = await db.baseline.findUnique({
      where: { creatorHandle_platform: { creatorHandle, platform } },
    });
    const alreadyCoveredByLastCheck = baseline && baseline.computedAt > latestStalePostedAt;
    const withinCooldown = baseline && Date.now() - baseline.computedAt.getTime() < BASELINE_RESCRAPE_COOLDOWN_MS;
    if (alreadyCoveredByLastCheck && withinCooldown) {
      await batchScoreVideos(sourceId).catch((err) => {
        console.warn(`[scoring] fallback rescore failed for source ${sourceId}: ${errorMessage(err)}`);
      });
      sourcesRescoredOnly++;
      continue;
    }

    let queued = false;
    try {
      const outstanding = await outstandingJobForSource(sourceId, 'refresh');
      // Assigned in the branch condition so the lookup only runs when nothing
      // is in flight — it is one more D1 read per group per sweep, and
      // outstandingJobForSource exists precisely to answer without one.
      let recentAttempt: { id: string; status: string } | null = null;
      if (outstanding) {
        console.log(
          `[scoring] stale too_fresh: ${creatorHandle} skipped — refresh already ${outstanding.status} on ${sourceId.slice(0, 8)}`,
        );
      } else if ((recentAttempt = await recentRefreshAttempt(sourceId))) {
        // The paid scrape already happened for this source inside the cooldown
        // and it did not clear the stale score — re-buying it is the SLA-140
        // loop. Name the attempt and its outcome so a reader can tell a failed
        // refresh (nothing was learned) from a completed-but-ineffective one
        // (something was learned and still wasn't enough); both fall back to
        // the free recompute.
        creatorsAttemptCooldown++;
        console.log(
          `[scoring] stale too_fresh: ${creatorHandle} skipped — refresh ${recentAttempt.status} ${recentAttempt.id.slice(0, 8)} on ${sourceId.slice(0, 8)} within ${RECENT_REFRESH_ATTEMPT_COOLDOWN_MS / 3_600_000}h, free recompute instead (SLA-140)`,
        );
      } else {
        const job = await enqueueRefreshJob({
          workspaceId,
          sourceId,
          videoLimit: STALE_RESCRAPE_LIMIT,
          deadlineAt: new Date(Date.now() + 30 * 60 * 1000),
          payload: {
            limitOverride: STALE_RESCRAPE_LIMIT,
            sourceTypeOverride: 'creator',
            queryOverride: creatorHandle,
          },
        });
        if (job.deduped) {
          // No new job: the publish resolved to an existing refresh row. Say
          // which case this is instead of claiming a queued scrape (SLA-329 —
          // counting a dedupe as queued is what hid this for four days). An
          // in-flight holder still means the creator will be rescored, so the
          // free fallback recompute stays off; a terminal holder gets it.
          creatorsDeduped++;
          queued = job.status === 'queued' || job.status === 'running';
          const holder = `${job.status} job ${job.id.slice(0, 8)}`;
          if (queued) {
            console.log(
              `[scoring] stale too_fresh: ${creatorHandle} NOT rescrape-queued — deduped onto ${holder} on ${sourceId.slice(0, 8)}`,
            );
          } else {
            // SLA-141: no job was created and none is in flight, so this
            // creator will not be rescraped. Since SLA-329 a terminal holder
            // releases its dedupe key and the publish is retried, so reaching
            // here means the release did not happen — warn, because the only
            // other symptom is videos sitting at too_fresh forever.
            creatorsDedupedTerminal++;
            console.warn(
              `[scoring] stale too_fresh: ${creatorHandle} NOT rescrape-queued and nothing in flight — deduped onto TERMINAL ${holder} on ${sourceId.slice(0, 8)} (SLA-141: the dedupe key did not release; this creator will stay stale until it does)`,
            );
          }
        } else {
          queued = true;
          creatorsRescraped++;
          console.log(
            `[scoring] stale too_fresh: queued creator scrape @${creatorHandle} via refresh worker (limit=${STALE_RESCRAPE_LIMIT})`,
          );
        }
      }
    } catch (err) {
      console.warn(`[scoring] stale too_fresh enqueue failed for creator ${creatorHandle}: ${errorMessage(err)}`);
    }

    // The refresh worker will persist + score. Only fall back to the free,
    // stale-data recompute when we could not even queue the scrape.
    if (!queued) {
      await batchScoreVideos(sourceId).catch((err) => {
        console.warn(`[scoring] fallback rescore failed for source ${sourceId}: ${errorMessage(err)}`);
      });
      sourcesRescoredOnly++;
    }
  }

  return { creatorsRescraped, sourcesRescoredOnly, creatorsDeduped, creatorsDedupedTerminal, creatorsAttemptCooldown };
}

/**
 * The most recent refresh job ATTEMPTED for this source inside the cooldown,
 * whatever its terminal status — `null` when there is none (or the read failed).
 *
 * Status is deliberately NOT filtered. The case that has to be caught is a job
 * that finished `done` and still didn't clear the stale score; a `failed`-only
 * filter misses exactly that one, and a `queued`/`running` filter duplicates
 * outstandingJobForSource, which the caller already checked first.
 *
 * `createdAt`, not `finishedAt`: the question is "have we already paid to look
 * at this source", and that is true from enqueue. A row still `queued` or
 * `running` is outstandingJobForSource's business, not this guard's — it runs
 * first and answers without this read.
 *
 * A best-effort guard, not a correctness gate: a failed read degrades to
 * "enqueue anyway" (the old behaviour) rather than blocking a rescrape.
 */
async function recentRefreshAttempt(
  sourceId: string,
): Promise<{ id: string; status: string } | null> {
  try {
    // Retry the transient D1 case: a blip here used to read as "no recent
    // attempt", which then fell through to enqueueRefreshJob and risked
    // double-buying a scrape we'd already paid for. A PERMANENT failure still
    // degrades to "enqueue anyway" below. SLA-386.
    const job = await retryTransientD1(() => db.mediaJob.findFirst({
      where: {
        sourceId,
        kind: 'refresh',
        createdAt: { gt: new Date(Date.now() - RECENT_REFRESH_ATTEMPT_COOLDOWN_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true },
    }));
    return job ?? null;
  } catch {
    return null;
  }
}

export async function batchScoreVideos(sourceId: string): Promise<ScoreResult[]> {
  // Only the fields scoring reads — this used to pull every full Video row
  // (transcript, rawJson, ...) per source per rescore.
  const videos = await db.video.findMany({
    where: { sourceId, ...NOT_TRIAL },
    orderBy: { postedAt: 'desc' },
    select: {
      id: true,
      creatorHandle: true,
      platform: true,
      views: true,
      likes: true,
      postedAt: true,
      creatorFollowers: true,
    },
  });

  const source = await db.source.findUnique({ where: { id: sourceId } });
  const workspaceId = source?.workspaceId;

  // A trial Reel scored before it was recognised keeps its Score row, and
  // every outlier list reads Score. Drop those; best-effort, like baselines.
  if (source?.platform === 'reels') {
    await db.score.deleteMany({
      where: { video: { sourceId, rawJson: { contains: TRIAL_RAW_MARK } } },
    }).catch((err) => {
      console.warn(`[scoring] trial score cleanup failed for source ${sourceId}: ${errorMessage(err)}`);
    });
  }

  // Group by creator (handle+platform carried on the group — TikTok handles
  // commonly contain underscores, so we never re-parse the key back out).
  const creatorGroups = new Map<string, { handle: string; platform: string; videos: typeof videos }>();
  for (const v of videos) {
    const key = `${v.creatorHandle}__${v.platform}`;
    if (!creatorGroups.has(key)) creatorGroups.set(key, { handle: v.creatorHandle, platform: v.platform, videos: [] });
    creatorGroups.get(key)!.videos.push(v);
  }

  // Compute baselines in ONE cross-source query (was: a per-creator loop that
  // fired ~2 DB round-trips per creator — slow and pooler-hostile, the Supabase
  // pooler reset idle connections mid-batch). sampleSize reflects global
  // creator history and drives the actual/estimated confidence label below.
  const batch = await computeCreatorBaselinesBatch(
    [...creatorGroups.values()].map(g => ({ handle: g.handle, platform: g.platform })),
  );
  const baselines = new Map<string, { median: number; sampleSize: number; metric: ScoreMetric }>();
  for (const [key, g] of creatorGroups) {
    const info = batch.get(key) ?? { medianViews: 500, sampleSize: 0 };
    const metric: ScoreMetric = info.metric === 'likes' || g.videos.some(viewsUnknown) ? 'likes' : 'views';
    // A views median cannot rank a likes metric: fall back to the source's.
    const own = (info.metric ?? 'views') === metric;
    baselines.set(key, { median: info.medianViews, sampleSize: own ? info.sampleSize : 0, metric });
  }

  // Source-level median: what "normal" looks like in this scrape/source.
  // Used when a creator has too little history for a meaningful personal baseline.
  const sourceBatchBaseline: Record<ScoreMetric, number> = {
    views: computeSearchBatchBaseline(videos.map(v => v.views)),
    likes: computeSearchBatchBaseline(videos.map(v => v.likes).filter(n => n > 0), METRIC_FLOOR.likes),
  };

  // Score each video — compute ALL results first, then persist in one shot.
  // SQLite (D1): the whole page goes out as ~N/18 chunky INSERT..ON CONFLICT
  // statements instead of N sequential score.upserts against the single D1
  // writer (a 200-video refresh was 200 round-trips; now ≤12).
  const results: ScoreResult[] = [];
  for (const video of videos) {
    const key = `${video.creatorHandle}__${video.platform}`;
    const baselineInfo = baselines.get(key) ?? { median: 500, sampleSize: 0, metric: 'views' as ScoreMetric };

    // actual  = enough creator history → score vs that creator's trimmed median
    // estimated = thin history → score vs THIS SOURCE's view median so hashtag/
    // keyword discovery still ranks true niche outliers (not a wall of 1.0x).
    const scoreType: 'actual' | 'estimated' =
      baselineInfo.sampleSize >= CREATOR_BASELINE_MIN_SAMPLE ? 'actual' : 'estimated';
    const { metric } = baselineInfo;
    const baseline =
      scoreType === 'actual' ? baselineInfo.median : sourceBatchBaseline[metric];
    const value = metric === 'likes' ? video.likes : video.views;
    const scored = scoreVideo(video.id, value, baseline, scoreType, video.creatorFollowers, metric);

    if (isTooFresh(video.postedAt)) {
      // Still compute the ratio so a 72k-view photo post is not a fake 0x
      // in the gallery. scoreType stays too_fresh so the 48h rescore path
      // picks it up once views have settled.
      results.push({
        ...scored,
        scoreType: 'too_fresh',
        explanation: `⏳ Too fresh — posted less than 48 hours ago. Early read: ${scored.explanation}`,
      });
      continue;
    }

    results.push(scored);
  }

  // Persist ONLY rows that actually changed (see pickChangedScores above) —
  // repeat rescores of an unchanged source used to be half of all D1 writes.
  const changed = await loadStoredScores(results.map((r) => r.videoId))
    .then((stored) => pickChangedScores(results, stored))
    .catch(() => results); // if the diff read fails, fall through to full upsert
  if (changed.length === 0) return results;

  if (dbDialect() === 'sqlite') {
    // D1 bulk upsert (rawBatch throws on Postgres — the branch above is the
    // line in the sand). Same upsert semantics as the Prisma per-row call:
    // create when the Score row is missing, overwrite + stamp scoredAt when it
    // exists, identical columns in both branches.
    await upsertScoresSqlite(changed);
  } else {
    for (const result of changed) {
      await db.score.upsert({
        where: { videoId: result.videoId },
        create: {
          videoId: result.videoId,
          outlierScore: result.outlierScore,
          scoreType: result.scoreType,
          explanation: result.explanation,
        },
        update: {
          outlierScore: result.outlierScore,
          scoreType: result.scoreType,
          explanation: result.explanation,
          scoredAt: new Date(),
        },
      });
    }
  }

  return results;
}
