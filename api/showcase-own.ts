// GET /api/showcase/own — our own outliers for the marketing site's home page
// (SLA-1848). No auth, same allow-list as /api/showcase: only posts owned by
// the showcase workspaces' owners are served, newest first, with live views
// and each post's score against its account's median.

import { listOwnOutliers } from '../src/social/showcase.js';
import { publicCors, showcaseWorkspaceIds } from './showcase.js';

// Every home-page visit hits this, and D1 reads are budgeted per day
// (src/cf/d1-read-budget.ts): one scan per isolate per TTL is plenty for
// metrics that sync every few hours.
const TTL_MS = 5 * 60_000;
let memo: { key: string; at: number; body: string } | null = null;

export async function OPTIONS(): Promise<Response> {
  return new Response(null, { status: 204, headers: publicCors() });
}

export async function GET(): Promise<Response> {
  const ids = showcaseWorkspaceIds();
  const key = ids.join(',');
  if (!memo || memo.key !== key || Date.now() - memo.at > TTL_MS) {
    const body = ids.length ? await listOwnOutliers(ids) : { syncedAt: null, reels: [] };
    memo = { key, at: Date.now(), body: JSON.stringify(body) };
  }
  return new Response(memo.body, {
    status: 200,
    // Metrics sync every few hours; browsers may reuse it for a few minutes.
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...publicCors() },
  });
}
