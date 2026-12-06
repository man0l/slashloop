// Our own outliers for the marketing site (SLA-1848): the posts we published
// through Slashloop that broke out, read live from social_posts so the home
// carousel shows this week's winners instead of a frozen snapshot.
//
// Owners come from the showcase workspaces (their ownerId), never from the
// request — only our own accounts are ever served. A post's outlier score is
// its views over its account's median across every published post, the same
// math as the site's snapshot (tools/proof-snapshot.mjs in slashloop-site).

import { rawBatch } from '../store.js';

export const OWN_MIN_VIEWS = 1000;
/** An outlier beats its own account's median by this much; 1K on an account
 *  that always does 1K is not one. */
export const OWN_MIN_SCORE = 2;
export const OWN_WINDOW_DAYS = 30;
export const OWN_LIMIT = 40;

export interface OwnOutlier {
  id: string;
  provider: string;
  handle: string;
  views: number;
  likes: number | null;
  publishedAt: string;
  url: string;
  hook: string;
  thumb: string | null;
  score: number;
}

export interface OwnOutliers {
  syncedAt: string | null;
  minViews: number;
  minScore: number;
  windowDays: number;
  totals: { posts: number; views: number; accounts: number };
  reels: OwnOutlier[];
}

interface ViewRow {
  account: string;
  views: number;
  synced: number | null;
}

interface ReelRow {
  id: string;
  account: string;
  provider: string;
  handle: string | null;
  views: number;
  likes: number | null;
  published: number;
  release_url: string;
  content: string;
  media: string | null;
}

// Every published post we can attribute to an account and a live permalink.
const PUBLISHED = `FROM social_posts p JOIN social_integrations i ON i.id = p.integration_id
  WHERE p.owner_id IN (SELECT "ownerId" FROM "Workspace" WHERE id IN (SELECT value FROM json_each(?1)) AND "ownerId" IS NOT NULL)
    AND p.state = 'PUBLISHED' AND p.release_url IS NOT NULL AND p.views IS NOT NULL`;

export async function listOwnOutliers(
  workspaceIds: string[],
  opts: { now?: number; minViews?: number; minScore?: number; windowDays?: number; limit?: number } = {},
): Promise<OwnOutliers> {
  const minViews = opts.minViews ?? OWN_MIN_VIEWS;
  const minScore = opts.minScore ?? OWN_MIN_SCORE;
  const windowDays = opts.windowDays ?? OWN_WINDOW_DAYS;
  const since = Math.floor((opts.now ?? Date.now()) / 1000) - windowDays * 86_400;
  const ids = JSON.stringify(workspaceIds);
  const [viewRows, reelRows] = (await rawBatch([
    {
      sql: `SELECT p.integration_id AS account, p.views AS views, p.metrics_synced_at AS synced ${PUBLISHED}`,
      params: [ids],
    },
    {
      sql: `SELECT p.id, p.integration_id AS account, p.provider, i.profile AS handle, p.views, p.likes, COALESCE(p.published_at, p.publish_date) AS published,
                   p.release_url, p.content, p.media
            ${PUBLISHED} AND p.views >= ?2 AND COALESCE(p.published_at, p.publish_date) >= ?3
            ORDER BY published DESC, p.views DESC`,
      params: [ids, minViews, since],
    },
  ])) as [ViewRow[], ReelRow[]];

  const byAccount = new Map<string, number[]>();
  let views = 0;
  let synced = 0;
  for (const r of viewRows ?? []) {
    const xs = byAccount.get(r.account) ?? [];
    xs.push(r.views);
    byAccount.set(r.account, xs);
    views += r.views;
    synced = Math.max(synced, r.synced ?? 0);
  }
  const medians = new Map([...byAccount].map(([k, xs]) => [k, median(xs)]));

  const scored = (reelRows ?? []).map((r): OwnOutlier => {
    const med = medians.get(r.account) ?? 0;
    return {
      id: r.id,
      provider: r.provider,
      handle: r.handle ?? '',
      views: r.views,
      likes: r.likes,
      publishedAt: new Date(r.published * 1000).toISOString(),
      url: r.release_url,
      hook: hook(r.content),
      thumb: thumbnail(r.media, r.provider, r.release_url),
      // A median of 0 (an account that is mostly unseen) would make every hit infinite.
      score: Math.round((r.views / Math.max(1, med)) * 10) / 10,
    };
  });
  const reels = scored.filter((r) => r.score >= minScore).slice(0, opts.limit ?? OWN_LIMIT);

  return {
    syncedAt: synced ? new Date(synced * 1000).toISOString() : null,
    minViews,
    minScore,
    windowDays,
    totals: { posts: viewRows?.length ?? 0, views, accounts: byAccount.size },
    reels,
  };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
}

// The card shows the hook: the caption's first line, minus the hashtag pile.
export function hook(content: string): string {
  const first = String(content ?? '').split('\n').find((l) => l.trim()) ?? '';
  return first.replace(/(\s*#\S+)+\s*$/, '').trim();
}

// The cover we published with (R2 / render worker URL); YouTube's own still
// when the post had none. Platform CDN URLs are never used — they expire.
export function thumbnail(media: string | null, provider: string, url: string): string | null {
  try {
    const items = JSON.parse(media ?? '[]') as Array<{ thumbnail?: string; type?: string; url?: string }>;
    const cover = items.find((m) => m.thumbnail)?.thumbnail ?? items.find((m) => m.type === 'image')?.url;
    if (cover && /^https:\/\//.test(cover)) return cover;
  } catch {
    // Malformed media JSON falls through to the platform still.
  }
  const yt = provider === 'youtube' ? /[?&]v=([\w-]{6,})/.exec(url)?.[1] ?? /\/shorts\/([\w-]{6,})/.exec(url)?.[1] : undefined;
  return yt ? `https://i.ytimg.com/vi/${yt}/hqdefault.jpg` : null;
}
