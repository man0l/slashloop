// /api/cron/social — engine tick, chained onto the worker's */2 scheduled
// handler (src/cf/worker.ts) because a dedicated */1 cron would exceed the
// Workers Free account cap of 5 triggers (and the old */1 drain was disabled
// for D1 contention — this handler must never repeat that: no sweeps, no
// queue wakes, just the bounded state machine).
//
// The token-refresh scan rides inside every tick: per-provider refresh leads
// (see REFRESH_LEAD_SECONDS) keep it to ONE LIMIT-5 query that returns zero
// rows between real refreshes, so running it per tick is
// cheaper than a separate daily cron. ?refresh=1 raises the scan limit for
// a manual full pass.
//
// The manual-post lookup (src/social/manual-lookup.ts) runs before the
// metrics sync, so a post it finds gets its first counters in the same tick.

import { socialEngineTick, socialManualLookupTick, socialMetricsTick, socialRefreshScan } from '../../src/social/index.js';
import { socialConfigFromEnv } from '../social.js';
import { corsHeaders } from '../../src/lib/cors.js';

function json(status: number, body: unknown, request: Request): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) } });
}

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET ?? '';
  return Boolean(secret) && request.headers.get('authorization') === `Bearer ${secret}`;
}

export async function OPTIONS(request: Request): Promise<Response> {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

async function runTick(request: Request): Promise<Response> {
  if (!authorized(request)) return json(401, { error: 'unauthorized' }, request);

  const url = new URL(request.url);
  const limit = Number(url.searchParams.get('limit'));
  const report = await socialEngineTick(
    socialConfigFromEnv(),
    Number.isFinite(limit) && limit > 0 ? { batchLimit: Math.min(limit, 25) } : {},
  );

  // Bounded token refresh. Isolated so a D1 timeout in the scan cannot 500
  // the tick after publishing already ran.
  let refresh: { scanned: number; refreshed: number; failed: number; error?: string };
  try {
    refresh = await socialRefreshScan(socialConfigFromEnv(), { limit: url.searchParams.get('refresh') === '1' ? 25 : 5 });
    if (refresh.scanned > 0) console.log(`[social] refresh: ${JSON.stringify(refresh)}`);
  } catch (err) {
    const message = (err as Error).message || 'refresh scan failed';
    console.error(`[social] refresh scan failed: ${message}`);
    refresh = { scanned: 0, refreshed: 0, failed: 0, error: message };
  }

  // Posts the user made by hand: find them on the account so their views
  // count. Same isolation as the scans around it.
  let lookup: { due: number; found: number; missing: number; failed: number; error?: string };
  try {
    lookup = await socialManualLookupTick(socialConfigFromEnv());
    if (lookup.due > 0) console.log(`[social] manual lookup: ${JSON.stringify(lookup)}`);
  } catch (err) {
    const message = (err as Error).message || 'manual lookup failed';
    console.error(`[social] manual lookup failed: ${message}`);
    lookup = { due: 0, found: 0, missing: 0, failed: 0, error: message };
  }

  // Metrics sync for published posts (calendar views). Same isolation: a
  // platform or D1 failure here never 500s a tick that already published.
  let metrics: { due: number; synced: number; failed: number; error?: string };
  try {
    metrics = await socialMetricsTick(socialConfigFromEnv(), { limit: url.searchParams.get('metrics') === '1' ? 25 : 6 });
    if (metrics.due > 0) console.log(`[social] metrics: ${JSON.stringify(metrics)}`);
  } catch (err) {
    const message = (err as Error).message || 'metrics sync failed';
    console.error(`[social] metrics sync failed: ${message}`);
    metrics = { due: 0, synced: 0, failed: 0, error: message };
  }

  console.log(`[social] tick: ${JSON.stringify(report)}`);
  return json(200, { ...report, refresh, lookup, metrics }, request);
}

/** GET /api/cron/social           → engine tick + bounded refresh scan
 *  GET /api/cron/social?refresh=1 → same, with a wider refresh scan */
export async function GET(request: Request): Promise<Response> {
  return runTick(request);
}

export const POST = GET;
