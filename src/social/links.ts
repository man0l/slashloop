// Post links → platform. A link the user pastes for a manually posted group
// belongs to the ONE post on that link's platform (an instagram.com link is
// never the Threads post's link), and the manual lookup (manual-lookup.ts)
// matches a link to the account's own media by its shortcode.

import { parseVideoLink, resolveShortLink } from '../lib/tools-video-url.js';
import type { ProviderId } from './types.js';

const HOSTS: Array<[ProviderId, RegExp]> = [
  ['instagram', /(^|\.)(instagram\.com|instagr\.am)$/],
  ['threads', /(^|\.)threads\.(net|com)$/],
  ['tiktok', /(^|\.)tiktok\.com$/],
  ['youtube', /(^|\.)(youtube\.com|youtu\.be)$/],
  ['pinterest', /(^|\.)(pinterest\.[a-z.]+|pin\.it)$/],
  ['facebook', /(^|\.)(facebook\.com|fb\.com|fb\.watch)$/],
];

/** The platform a post URL lives on, or null for an unknown host / non-URL. */
export function providerForUrl(url: string): ProviderId | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  return HOSTS.find(([, re]) => re.test(host))?.[0] ?? null;
}

const SHORTCODE: Partial<Record<ProviderId, (u: URL) => string | null | undefined>> = {
  // /p/X, /reel/X, /reels/X, /tv/X — also behind a /<username>/ prefix.
  instagram: (u) => /\/(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/.exec(u.pathname)?.[1],
  // /@user/post/X
  threads: (u) => /\/post\/([A-Za-z0-9_-]+)/.exec(u.pathname)?.[1],
  // /@user/video/X, /@user/photo/X — the numeric post id.
  tiktok: (u) => /\/(?:video|photo)\/(\d+)/.exec(u.pathname)?.[1],
  // watch?v=X, /shorts/X, /live/X, youtu.be/X — the 11-char video id.
  youtube: (u) =>
    u.searchParams.get('v') ?? (u.hostname.endsWith('youtu.be') ? /^\/([A-Za-z0-9_-]{11})/ : /\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/).exec(u.pathname)?.[1],
};

/** The post's shortcode in a permalink; null for a profile link or another platform. */
export function postShortcode(provider: ProviderId, url: string | null | undefined): string | null {
  if (!url || providerForUrl(url) !== provider) return null;
  try {
    return SHORTCODE[provider]?.(new URL(url)) ?? null;
  } catch {
    return null;
  }
}

/** The link the TikTok app's share button copies (vm.tiktok.com/X) names no
 *  post: follow it to the video's own URL. Any other link, or one that does
 *  not lead to a video, is returned as is. */
export async function expandShortLink(url: string): Promise<string> {
  const parsed = parseVideoLink(url);
  if (parsed.kind !== 'short') return url;
  const target = await resolveShortLink(parsed.url, fetch);
  return target && 'url' in target ? target.url : url;
}

export type LinkRouteError = { error: 'invalid_release_url' | 'release_url_no_match' | 'release_url_ambiguous'; message: string };

/**
 * Route each URL to the one post of its platform among `posts`. A URL whose
 * platform has no post here is `release_url_no_match`; two posts on that
 * platform (two Instagram accounts), or two URLs for one platform, are
 * `release_url_ambiguous` — the caller must name the post.
 */
export function routeLinks(
  posts: Array<{ id: string; provider: ProviderId }>,
  urls: string[],
): { ok: true; links: Map<string, string> } | ({ ok: false } & LinkRouteError) {
  const links = new Map<string, string>();
  const claimed = new Set<ProviderId>();
  for (const url of urls) {
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'invalid_release_url', message: 'releaseUrl must be an http(s) URL.' };
    const provider = providerForUrl(url);
    const matches = posts.filter((p) => p.provider === provider);
    if (!provider || !matches.length) {
      return {
        ok: false,
        error: 'release_url_no_match',
        message: `${url} is not a link to any platform in this post (${[...new Set(posts.map((p) => p.provider))].join(', ') || 'none'}).`,
      };
    }
    if (matches.length > 1 || claimed.has(provider)) {
      return { ok: false, error: 'release_url_ambiguous', message: `This post has more than one ${provider} link or account — pass postId to say which post the link is for.` };
    }
    claimed.add(provider);
    links.set(matches[0]!.id, url);
  }
  return { ok: true, links };
}
