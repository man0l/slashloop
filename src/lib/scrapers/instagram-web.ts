// ---------------------------------------------------------------------------
// Instagram Reels — anonymous web scrape through the residential proxy.
//
// Recipe probed live on 2026-11-21 (SLA-1630, SLA-1635, SLA-1637):
//
//   * `GET /<user>/reels/` with browser document headers, no cookies, answers
//     200 through the residential exit. Its `<script type="application/json"
//     data-sjs>` blobs carry `xig_user_by_username.polaris_clips_connection`:
//     the LATEST 12 Reels with code, play_count, like_count, comment_count,
//     cover (`display_uri`) and pin state, plus the profile's follower_count.
//   * `GET /reel/<code>/` carries the full media object under
//     `xig_polaris_media.if_not_gated_logged_out`: caption, taken_at,
//     video_versions (progressive MP4), clips_metadata (audio), dash manifest.
//
// What does NOT work logged out, so do not spend traffic re-trying it:
//   * Pagination past 12. The Reels-tab GraphQL query answers 200 with
//     `xig_user_by_username: null`; `web_profile_info`, `feed/user`,
//     `clips/user` and `?__a=1` are 404 / require_login. A Reels source is
//     therefore a "latest 12" window, which is what daily outlier tracking
//     needs anyway.
//   * Hashtag / keyword search — login-walled.
//
// Traffic decisions:
//   * The media pk encodes its creation time, so the tab page alone gives a
//     postedAt good to a few minutes. Recency and the incremental watermark
//     are applied BEFORE any per-Reel page is fetched; a refresh of a quiet
//     account costs one tab page.
//   * Both pages stop reading once the blob we need has closed (~70% of the
//     document).
//   * Login walls are per exit IP (SLA-1753: one residential IP 302s to
//     /accounts/login/?...&is_from_rle, the next serves the tab). So every
//     page goes out on a fresh tunnel (a pooled retry would reuse the walled
//     IP), and redirects are not followed: the 302 is ~0 bytes, the login
//     page it points at is ~445KB.
//
// Trial Reels (SLA-1850, probed on @outsmartapp 2026-12-06): logged out is a
// non-follower, and trial Reels are shown ONLY to non-followers. So the clips
// connection above can be all trials (12 test Reels from one morning) while
// the Reels a follower sees, the account's real winners, are only on the
// profile grid: `GET /<user>/` → `polaris_ordered_timeline_connection`, the
// latest 12 posts with code, pk, product_type and pin state, but NO counts.
//   * A clips Reel that is missing from the grid while the grid covers its
//     date is `trial`. It is kept (it shows what the account is testing) but
//     never enters the feed, the baselines or the outlier list.
//   * A grid Reel the clips connection did not carry has no view count
//     anywhere logged out (reel page and embed give likes only), so it goes
//     out with views 0 and its Reel page's likes; scoring then ranks that
//     creator on likes (src/scoring.ts).
// ---------------------------------------------------------------------------

import type { NormalizedVideo } from '../../normalizers.js';
import { proxyFetch, proxyFetchBuffer } from './proxy-http.js';

export interface InstagramHttpResult {
  status: number;
  ok: boolean;
  text: string;
  bytes: number;
}

export interface InstagramHttpBufferResult {
  status: number;
  ok: boolean;
  buffer: Buffer;
  bytes: number;
}

/** Pluggable transport: tests inject fixtures, production goes through the proxy. */
export interface InstagramHttp {
  /** `profilePage`: also stop at `</head>` when the handle does not exist. */
  getText(url: string, opts?: { stopAfter?: string; profilePage?: boolean }): Promise<InstagramHttpResult>;
  getBuffer(url: string, maxBytes: number): Promise<InstagramHttpBufferResult>;
}

const WEB_BASE = 'https://www.instagram.com';

/** Instagram's own epoch for media ids (2011-08-24T21:07:01.721Z). */
const IG_ID_EPOCH_MS = 1314220021721;

/** Pages are ~650KB; the blobs we read close by ~510KB. */
const PAGE_MAX_BYTES = 1024 * 1024;

/** Tab attempts. A walled attempt costs a 302 and a handshake, not a page. */
export const INSTAGRAM_TAB_ATTEMPTS = 5;
/** Grid attempts. Without the grid the scrape still runs, untagged. */
export const INSTAGRAM_GRID_ATTEMPTS = 3;
/** Reel page attempts. */
export const INSTAGRAM_REEL_ATTEMPTS = 3;

/** The Reels tab only ever yields this many items logged out. */
export const INSTAGRAM_TAB_PAGE_SIZE = 12;

/** Modelled bytes for the traffic pre-authorisation. */
export const ESTIMATED_IG_TAB_BYTES = 480 * 1024;
export const ESTIMATED_IG_GRID_BYTES = 540 * 1024;
export const ESTIMATED_IG_REEL_PAGE_BYTES = 520 * 1024;

const SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';

const DOCUMENT_HEADERS: Record<string, string> = {
  'User-Agent': SAFARI_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
};

let sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** Test seam — swaps the retry/pacing sleep; returns the previous one. */
export function setInstagramSleep(fn: (ms: number) => Promise<void>): (ms: number) => Promise<void> {
  const prev = sleep;
  sleep = fn;
  return prev;
}

/** True once `marker` appeared and the script element holding it has closed. */
export function blobClosed(text: string, marker: string): boolean {
  const at = text.indexOf(marker);
  return at >= 0 && text.indexOf('</script>', at) > at;
}

/**
 * A profile page whose `<head>` closed without og:description is Instagram's
 * shell for a handle that does not exist: 200, ~540KB, no data blobs (probed
 * 2026-11-28). A real profile has og:description ~10KB in.
 */
export function profileMissing(text: string): boolean {
  const head = text.indexOf('</head>');
  return head >= 0 && !text.slice(0, head).includes('og:description');
}

export const proxyInstagramHttp: InstagramHttp = {
  async getText(url, opts) {
    const marker = opts?.stopAfter;
    const profilePage = Boolean(opts?.profilePage);
    const r = await proxyFetch(url, {
      headers: DOCUMENT_HEADERS,
      maxBytes: PAGE_MAX_BYTES,
      stopWhen: marker || profilePage
        ? (t) => (marker ? blobClosed(t, marker) : false) || (profilePage && profileMissing(t))
        : undefined,
      timeoutMs: 30_000,
      freshExit: true,
      redirect: 'manual',
    });
    return { status: r.status, ok: r.ok, text: r.text, bytes: r.bytes };
  },
  async getBuffer(url, maxBytes) {
    const headers = { 'User-Agent': SAFARI_UA, Accept: 'video/mp4,video/*,*/*', Referer: `${WEB_BASE}/` };
    // The signed CDN URL answers datacenter IPs (probed 2026-11-21), so try it
    // direct first: an MP4 is ~4MB, and on the proxy that is the whole bill.
    const direct = await fetchDirect(url, headers, maxBytes).catch(() => null);
    if (direct?.ok) return direct;
    const r = await proxyFetchBuffer(url, { headers, maxBytes, compress: false, timeoutMs: 60_000 });
    return { status: r.status, ok: r.ok, buffer: r.buffer, bytes: r.bytes };
  },
};

/** Unmetered GET off the proxy; reads at most maxBytes. */
async function fetchDirect(
  url: string,
  headers: Record<string, string>,
  maxBytes: number,
): Promise<InstagramHttpBufferResult> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, ok: false, buffer: Buffer.alloc(0), bytes: 0 };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total >= maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const buffer = Buffer.concat(chunks);
  return { status: res.status, ok: true, buffer, bytes: 0 };
}

// --- identity ----------------------------------------------------------------

/**
 * `@user`, `user`, or any instagram.com URL under the profile → `user`.
 * Null for anything that is not a valid Instagram username.
 */
export function parseInstagramUsername(query: string): string | null {
  let q = query.trim();
  // `/popular/<user>/` is Instagram's logged-out SEO landing for a profile.
  const url = q.match(/instagram\.com\/(?:popular\/)?([^/?#]+)/i);
  if (url?.[1]) q = url[1];
  q = q.replace(/^@/, '').toLowerCase();
  if (['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts'].includes(q)) return null;
  return /^[a-z0-9._]{1,30}$/.test(q) ? q : null;
}

/** Shortcode out of /reel/<code>/, /reels/<code>/, /p/<code>/ or /tv/<code>/. */
export function extractInstagramShortcode(url: string): string | null {
  const m = url.match(/instagram\.com\/(?:[^/]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]{5,})/i);
  return m?.[1] ?? null;
}

export function isInstagramUrl(url: string): boolean {
  return /^https?:\/\/(?:www\.|m\.)?instagram\.com\//i.test(url);
}

export function reelUrl(code: string): string {
  return `${WEB_BASE}/reel/${code}/`;
}

/** Creation time encoded in a media pk (top 41 bits = ms since the IG epoch). */
export function postedAtFromPk(pk: unknown): Date | null {
  if (pk == null) return null;
  const digits = String(pk).match(/^\d{10,25}/)?.[0];
  if (!digits) return null;
  try {
    const ms = Number(BigInt(digits) >> 23n) + IG_ID_EPOCH_MS;
    return Number.isFinite(ms) && ms > IG_ID_EPOCH_MS ? new Date(ms) : null;
  } catch {
    return null;
  }
}

// --- page parsing --------------------------------------------------------------

const SJS_RE = /<script type="application\/json"[^>]*\bdata-sjs\b[^>]*>([\s\S]*?)<\/script>/g;

/** Every data-sjs blob that parses. Blobs mentioning none of `markers` are skipped unparsed. */
export function extractSjsBlobs(html: string, markers: string[] = []): any[] {
  const out: any[] = [];
  for (const m of html.matchAll(SJS_RE)) {
    const body = m[1];
    if (!body || (markers.length && !markers.some(k => body.includes(k)))) continue;
    try { out.push(JSON.parse(body)); } catch { /* truncated or not JSON */ }
  }
  return out;
}

function* walk(o: unknown): Generator<Record<string, any>> {
  if (Array.isArray(o)) {
    for (const v of o) yield* walk(v);
  } else if (o && typeof o === 'object') {
    yield o as Record<string, any>;
    for (const v of Object.values(o)) yield* walk(v);
  }
}

export interface InstagramProfile {
  username: string;
  pk: string | null;
  followers: number | null;
  isPrivate: boolean;
}

/**
 * Where the Reel was seen (SLA-1850). `reels_tab`: the clips connection, with
 * plays. `grid`: only on the profile grid, so no view count logged out.
 * `trial`: in the clips connection but not on the profile, so only
 * non-followers are shown it.
 */
export type ReelSurface = 'reels_tab' | 'grid' | 'trial';

export interface InstagramTabReel {
  code: string;
  pk: string | null;
  plays: number;
  likes: number | null;
  comments: number;
  coverUrl: string;
  pinned: boolean;
  countsHidden: boolean;
  surface: ReelSurface;
}

export interface ReelsTabPage {
  profile: InstagramProfile | null;
  reels: InstagramTabReel[];
  hasNextPage: boolean;
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v);
  return v != null && Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

/**
 * Read the Reels tab. `like_and_view_counts_disabled` makes Instagram serve a
 * placeholder like_count (3 on every hidden Reel), so likes become null there.
 */
export function parseReelsTab(html: string, username: string): ReelsTabPage {
  let profile: InstagramProfile | null = null;
  const reels: InstagramTabReel[] = [];
  const seen = new Set<string>();
  let hasNextPage = false;

  for (const blob of extractSjsBlobs(html, ['polaris_clips_connection', 'follower_count'])) {
    for (const node of walk(blob)) {
      if (!profile && typeof node.follower_count === 'number' && String(node.username ?? '').toLowerCase() === username) {
        profile = {
          username,
          pk: node.pk != null ? String(node.pk) : (node.id != null ? String(node.id) : null),
          followers: num(node.follower_count),
          isPrivate: Boolean(node.is_private),
        };
      }
      const conn = node.polaris_clips_connection;
      if (!conn || !Array.isArray(conn.edges)) continue;
      hasNextPage = hasNextPage || Boolean(conn.page_info?.has_next_page);
      for (const edge of conn.edges) {
        const n = edge?.node;
        const code = typeof n?.code === 'string' ? n.code : null;
        if (!code || seen.has(code)) continue;
        seen.add(code);
        const hidden = Boolean(n.like_and_view_counts_disabled);
        reels.push({
          code,
          pk: n.pk != null ? String(n.pk) : null,
          plays: num(n.play_count ?? n.view_count ?? n.ig_play_count) ?? 0,
          likes: hidden ? null : num(n.like_count),
          comments: num(n.comment_count) ?? 0,
          coverUrl: typeof n.display_uri === 'string' ? n.display_uri : '',
          pinned: Array.isArray(n.clips_tab_pinned_user_ids) && n.clips_tab_pinned_user_ids.length > 0,
          countsHidden: hidden,
          surface: 'reels_tab',
        });
      }
    }
  }

  // Follower count only, when the profile blob was not in the page.
  if (!profile) {
    const og = html.match(/<meta property="og:description" content="([\d.,]+)([KkMm]?) Followers/);
    if (og) {
      const base = Number(og[1]!.replace(/,/g, ''));
      const mult = /k/i.test(og[2] ?? '') ? 1e3 : /m/i.test(og[2] ?? '') ? 1e6 : 1;
      profile = { username, pk: null, followers: Number.isFinite(base) ? Math.round(base * mult) : null, isPrivate: false };
    }
  }

  return { profile, reels, hasNextPage };
}

export interface ProfileGrid {
  /** Every post code on the grid, Reel or not. */
  codes: Set<string>;
  /** The grid's Reels, as tab entries without counts (surface `grid`). */
  reels: InstagramTabReel[];
  /** Oldest unpinned post: the grid vouches for nothing posted before it. */
  oldestAt: Date | null;
  hasNextPage: boolean;
}

/** Read the profile grid (`polaris_ordered_timeline_connection` on `/<user>/`). */
export function parseProfileGrid(html: string): ProfileGrid {
  const codes = new Set<string>();
  const reels: InstagramTabReel[] = [];
  let oldestAt: Date | null = null;
  let hasNextPage = false;

  for (const blob of extractSjsBlobs(html, ['polaris_ordered_timeline_connection'])) {
    for (const node of walk(blob)) {
      const conn = node.polaris_ordered_timeline_connection;
      if (!conn || !Array.isArray(conn.edges)) continue;
      hasNextPage = hasNextPage || Boolean(conn.page_info?.has_next_page);
      for (const edge of conn.edges) {
        const n = edge?.node;
        const code = typeof n?.code === 'string' ? n.code : null;
        if (!code || codes.has(code)) continue;
        codes.add(code);
        const pk = n.pk != null ? String(n.pk) : null;
        const pinned = Array.isArray(n.timeline_pinned_user_ids) && n.timeline_pinned_user_ids.length > 0;
        const at = postedAtFromPk(pk);
        if (!pinned && at && (!oldestAt || at < oldestAt)) oldestAt = at;
        if (n.product_type !== 'clips') continue;
        reels.push({
          code,
          pk,
          plays: 0,
          likes: null,
          comments: 0,
          coverUrl: typeof n.display_uri === 'string' ? n.display_uri : '',
          pinned,
          countsHidden: false,
          surface: 'grid',
        });
      }
    }
  }
  return { codes, reels, oldestAt, hasNextPage };
}

/**
 * Tag the clips connection against the grid. A clips Reel the grid does not
 * hold is `trial` only where the grid covers its date (the whole account when
 * the grid has no next page); older ones are past the grid's window and stay
 * `reels_tab`. Grid Reels the clips connection missed are added as `grid`.
 *
 * Known false positive: a Reel the creator removed from the profile grid is
 * still on their Reels tab, and reads as `trial` here.
 */
export function mergeReelSurfaces(tab: InstagramTabReel[], grid: ProfileGrid | null): InstagramTabReel[] {
  if (!grid || grid.codes.size === 0) return tab;
  const covers = (r: InstagramTabReel): boolean => {
    if (!grid.hasNextPage) return true;
    const at = postedAtFromPk(r.pk);
    return Boolean(at && grid.oldestAt && at >= grid.oldestAt);
  };
  const out = tab.map((r): InstagramTabReel => (
    !grid.codes.has(r.code) && !r.pinned && covers(r) ? { ...r, surface: 'trial' } : r
  ));
  const inTab = new Set(tab.map(r => r.code));
  for (const g of grid.reels) if (!inTab.has(g.code)) out.push(g);
  return out;
}

/** The media object for `code` on a /reel/<code>/ page, or null. */
export function parseReelPage(html: string, code: string): Record<string, any> | null {
  for (const blob of extractSjsBlobs(html, [`"${code}"`])) {
    for (const node of walk(blob)) {
      if (node.code === code && (Array.isArray(node.video_versions) || node.media_type != null)) return node;
    }
  }
  return null;
}

/** Seconds, from the dash manifest or the efg tag on a video_versions URL. */
export function reelDurationSec(media: Record<string, any> | null): number | null {
  if (!media) return null;
  const direct = num(media.video_duration);
  if (direct) return direct;
  const iso = String(media.video_dash_manifest ?? '').match(/mediaPresentationDuration="PT(?:(\d+)M)?([\d.]+)S"/);
  if (iso) return Math.round(Number(iso[1] ?? 0) * 60 + Number(iso[2]));
  for (const v of Array.isArray(media.video_versions) ? media.video_versions : []) {
    const efg = typeof v?.url === 'string' ? new URL(v.url).searchParams.get('efg') : null;
    if (!efg) continue;
    try {
      const tag = JSON.parse(Buffer.from(efg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      const d = num(tag?.duration_s);
      if (d) return d;
    } catch { /* not base64 JSON */ }
  }
  return null;
}

/** Progressive MP4 candidates. All rungs served logged out are the same 720p file today. */
export function reelVideoUrls(media: Record<string, any> | null): string[] {
  const list = Array.isArray(media?.video_versions) ? media!.video_versions : [];
  return [...new Set<string>(list.map((v: any) => v?.url).filter((u: unknown): u is string => typeof u === 'string' && u.startsWith('http')))];
}

function reelCoverUrl(media: Record<string, any> | null): string | null {
  const c = media?.image_versions2?.candidates;
  if (Array.isArray(c) && typeof c[0]?.url === 'string') return c[0].url;
  return typeof media?.display_uri === 'string' ? media.display_uri : null;
}

function reelSound(media: Record<string, any> | null, username: string): NormalizedVideo['sound'] {
  const meta = media?.clips_metadata;
  const music = meta?.music_info?.music_asset_info;
  if (music && (music.audio_asset_id || music.title)) {
    return {
      id: String(music.audio_asset_id ?? music.audio_cluster_id ?? music.title),
      title: String(music.title ?? 'licensed track'),
      author: String(music.display_artist ?? ''),
    };
  }
  const original = meta?.original_sound_info;
  if (original && (original.audio_asset_id || original.original_audio_title)) {
    return {
      id: String(original.audio_asset_id ?? `original:${username}`),
      title: String(original.original_audio_title ?? 'Original audio'),
      author: String(original.ig_artist?.username ?? username),
    };
  }
  return null;
}

/** Tab entry + (optional) hydrated media → the shared shape. */
export function normalizeReel(
  tab: InstagramTabReel,
  media: Record<string, any> | null,
  profile: InstagramProfile | null,
  username: string,
): NormalizedVideo {
  const takenAt = num(media?.taken_at);
  const postedAt = takenAt ? new Date(takenAt * 1000) : (postedAtFromPk(tab.pk ?? media?.pk) ?? new Date());
  const hidden = tab.countsHidden || Boolean(media?.like_and_view_counts_disabled);
  const likes = hidden ? null : (tab.likes ?? num(media?.like_count));
  const handle = String(media?.user?.username ?? username).toLowerCase();
  return {
    platform: 'reels',
    externalId: tab.code,
    url: reelUrl(tab.code),
    thumbnailUrl: reelCoverUrl(media) ?? tab.coverUrl,
    creatorHandle: handle,
    creatorFollowers: profile?.followers ?? null,
    caption: typeof media?.caption?.text === 'string' ? media.caption.text : '',
    postedAt: postedAt.toISOString(),
    views: tab.plays,
    likes: likes ?? 0,
    comments: Math.max(tab.comments, num(media?.comment_count) ?? 0),
    shares: null,
    saves: null,
    durationSec: reelDurationSec(media),
    transcript: null,
    transcriptSource: 'none',
    sound: reelSound(media, handle),
    ...(tab.surface === 'trial' ? { trial: true } : {}),
    // Compact on purpose: rawJson is persisted per video, and the media object
    // is ~50KB of expiring signed URLs and a dash manifest.
    raw: {
      source: 'instagram-web',
      code: tab.code,
      pk: tab.pk ?? (media?.pk != null ? String(media.pk) : null),
      surface: tab.surface,
      pinned: tab.pinned,
      likesHidden: hidden,
      hydrated: Boolean(media),
      productType: media?.product_type ?? 'clips',
      aiLabel: media?.ai_label_info?.attribution_label_text ?? null,
    },
  };
}

// --- fetchers ------------------------------------------------------------------

interface PageOptions {
  stopAfter: string;
  attempts: number;
  profilePage?: boolean;
  /** Every attempt's http status, for the log line. */
  statuses?: number[];
  /** Stop retrying: the failed answer is final. */
  giveUp?: (r: { text: string; status: number }) => boolean;
}

async function getPage(
  http: InstagramHttp,
  url: string,
  ok: (text: string) => boolean,
  opts: PageOptions,
): Promise<{ text: string; status: number } | null> {
  const { attempts, statuses = [] } = opts;
  let last: { text: string; status: number } | null = null;
  for (let i = 0; i < attempts; i++) {
    // A dropped tunnel or a 30s timeout throws (probed 2026-12-06: ~1 in 6
    // pages). That is one bad exit, not a failed scrape: retry like a wall.
    const r = await http.getText(url, { stopAfter: opts.stopAfter, profilePage: opts.profilePage })
      .catch((): InstagramHttpResult => ({ status: 0, ok: false, text: '', bytes: 0 }));
    last = { text: r.text, status: r.status };
    statuses.push(r.status);
    if (r.ok && ok(r.text)) return last;
    if (opts.giveUp?.(last)) break;
    // 302 → login wall and dropped tunnels clear on a fresh exit IP; every
    // attempt opens its own tunnel (proxyInstagramHttp: freshExit), so a wall
    // needs no cool-down, only the next IP.
    const walled = r.status >= 300 && r.status < 400;
    if (i < attempts - 1) await sleep(walled ? 100 + Math.random() * 300 : 500 + Math.random() * 1500);
  }
  return last && ok(last.text) ? last : null;
}

export interface InstagramReelsRequest {
  limit: number;
  postedAfter?: Date;
  /** Per-Reel page reads for caption/date/duration. Default: every Reel kept. */
  hydrate?: number;
}

export interface InstagramReelsResult {
  items: NormalizedVideo[];
  rawCount: number;
  notices: string[];
}

export async function fetchCreatorReels(
  query: string,
  req: InstagramReelsRequest,
  http: InstagramHttp = proxyInstagramHttp,
): Promise<InstagramReelsResult> {
  const username = parseInstagramUsername(query);
  if (!username) {
    return { items: [], rawCount: 0, notices: [`"${query}" is not an Instagram username — pass @handle or an instagram.com profile URL`] };
  }

  const statuses: number[] = [];
  // Two exits agreeing the handle is gone is an answer, not a wall.
  let missing = 0;
  const tab = await getPage(
    http,
    `${WEB_BASE}/${encodeURIComponent(username)}/reels/`,
    (t) => t.includes('polaris_clips_connection') || t.includes('"is_private":true'),
    {
      stopAfter: 'polaris_clips_connection',
      attempts: INSTAGRAM_TAB_ATTEMPTS,
      profilePage: true,
      statuses,
      giveUp: (r) => r.status === 200 && profileMissing(r.text) && ++missing >= 2,
    },
  );
  if (!tab && missing >= 2) {
    return { items: [], rawCount: 0, notices: [`Instagram has no account @${username} — check the handle (renamed or deleted?)`] };
  }
  if (!tab) {
    console.warn(`[instagram] @${username} Reels tab not served after ${statuses.length} tries (http ${statuses.join(',')})`);
    return {
      items: [],
      rawCount: 0,
      notices: [`Instagram did not serve @${username}'s Reels tab (login wall or missing account) — retry later or check the handle`],
    };
  }

  const page = parseReelsTab(tab.text, username);
  const notices: string[] = [];
  if (page.profile?.isPrivate) {
    return { items: [], rawCount: 0, notices: [`@${username} is a private Instagram account — nothing can be scraped`] };
  }

  const gridPage = await getPage(
    http,
    `${WEB_BASE}/${encodeURIComponent(username)}/`,
    (t) => t.includes('polaris_ordered_timeline_connection'),
    {
      stopAfter: 'polaris_ordered_timeline_connection',
      attempts: INSTAGRAM_GRID_ATTEMPTS,
      giveUp: (r) => r.status === 404,
    },
  );
  const grid = gridPage ? parseProfileGrid(gridPage.text) : null;
  if (!grid) {
    notices.push(`[info] @${username}'s profile grid did not load — trial Reels could not be told apart this run`);
  }

  const merged = mergeReelSurfaces(page.reels, grid);
  if (!merged.length) {
    return { items: [], rawCount: 0, notices: [`@${username} has no public Reels`] };
  }

  const byRecency = (list: InstagramTabReel[]) => {
    let dated = list.map(r => ({ r, at: postedAtFromPk(r.pk) }));
    if (req.postedAfter) {
      const cutoff = req.postedAfter.getTime();
      dated = dated.filter(d => !d.at || d.at.getTime() >= cutoff);
    }
    return dated.sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0));
  };
  // "Recent N" means the newest N a follower can see; trials ride along on
  // tab stats only (no Reel page: they are never shown or scored).
  const visible = merged.filter(r => r.surface !== 'trial');
  const trials = byRecency(merged.filter(r => r.surface === 'trial'));
  const kept = byRecency(visible).slice(0, Math.max(0, req.limit));

  const hydrateN = Math.min(kept.length, req.hydrate ?? kept.length);
  const items: NormalizedVideo[] = [];
  let missed = 0;
  for (let i = 0; i < kept.length; i++) {
    const { r } = kept[i]!;
    let media: Record<string, any> | null = null;
    if (i < hydrateN) {
      const p = await getPage(http, reelUrl(r.code), (t) => t.includes('xig_polaris_media') || t.includes(`"code":"${r.code}"`), { stopAfter: 'xig_polaris_media', attempts: INSTAGRAM_REEL_ATTEMPTS });
      media = p ? parseReelPage(p.text, r.code) : null;
      if (!media) missed++;
      if (i < hydrateN - 1) await sleep(300 + Math.random() * 700);
    }
    items.push(normalizeReel(r, media, page.profile, username));
  }
  for (const { r } of trials) items.push(normalizeReel(r, null, page.profile, username));

  if ((page.hasNextPage || grid?.hasNextPage) && req.limit > visible.length && !req.postedAfter) {
    notices.push(`[info] Instagram serves only the latest ${INSTAGRAM_TAB_PAGE_SIZE} Reels without login — older Reels of @${username} are not reachable`);
  }
  if (missed) {
    notices.push(`[info] ${missed} of ${hydrateN} Reel pages did not load; those rows carry tab stats only (no caption, approximate date)`);
  }
  if (trials.length) {
    notices.push(`[info] ${trials.length} trial Reel${trials.length === 1 ? '' : 's'} of @${username} (shown only to non-followers, not on the profile) kept out of the feed and baselines`);
  }
  const noViews = kept.filter(k => k.r.surface === 'grid').length;
  if (noViews) {
    notices.push(`[info] Instagram shows no view count logged out for ${noViews} of @${username}'s profile Reels — they are scored on likes`);
  }
  return { items, rawCount: merged.length, notices };
}

/** The media object for one Reel URL, with retries. */
export async function fetchReelMedia(
  url: string,
  http: InstagramHttp = proxyInstagramHttp,
): Promise<Record<string, any>> {
  const code = extractInstagramShortcode(url);
  if (!code) throw new Error(`Could not read an Instagram shortcode out of "${url}"`);
  const page = await getPage(http, reelUrl(code), (t) => t.includes('xig_polaris_media') || t.includes(`"code":"${code}"`), { stopAfter: 'xig_polaris_media', attempts: INSTAGRAM_REEL_ATTEMPTS });
  const media = page ? parseReelPage(page.text, code) : null;
  if (!media) {
    throw new Error(`Instagram Reel page had no media for ${code} (http=${page?.status ?? 0}) — the post may be deleted, private, or login-walled`);
  }
  return media;
}

export function estimateInstagramScrapeBytes(limit: number, hydrate: number): number {
  return ESTIMATED_IG_TAB_BYTES + ESTIMATED_IG_GRID_BYTES + Math.min(Math.max(0, limit), hydrate, INSTAGRAM_TAB_PAGE_SIZE) * ESTIMATED_IG_REEL_PAGE_BYTES;
}
