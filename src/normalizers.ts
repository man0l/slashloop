// ---------------------------------------------------------------------------
// Video Normalization Layer
// Maps raw scraper outputs from TikTok, Instagram Reels, and YouTube Shorts
// into a shared NormalizedVideo interface.
// ---------------------------------------------------------------------------

export interface NormalizedVideo {
  platform: 'tiktok' | 'reels' | 'shorts';
  externalId: string;
  url: string;
  /** Source-CDN cover URL. Signed and short-lived on TikTok/IG; stable on YouTube. */
  thumbnailUrl: string;
  creatorHandle: string;
  creatorFollowers: number | null;
  caption: string;
  postedAt: string; // ISO
  views: number;
  likes: number;
  comments: number;
  shares: number | null;
  saves: number | null;
  durationSec: number | null;
  transcript: string | null;
  transcriptSource: 'captions' | 'asr' | 'none';
  /** TikTok sound when the scrape included musicMeta / music. */
  sound: { id: string; title: string; author: string } | null;
  /**
   * An Instagram trial Reel: shown only to non-followers, never on the
   * profile (SLA-1850). Stored hidden, like a baseline sample, and kept out of
   * baselines and scores. `raw` carries TRIAL_RAW_MARK for the scoring reads.
   */
  trial?: boolean;
  raw: any;
}

/** How a trial Reel reads in a stored rawJson (`raw.surface === 'trial'`). */
export const TRIAL_RAW_MARK = '"surface":"trial"';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Pull a durable sound identity out of a TikTok scrape item.
 * clockworks uses musicMeta.{musicId,musicName,musicAuthor}; the web item
 * uses music.{id,title,authorName}. Original audio still counts — the
 * discover "sounds" list is "what audio is this niche posting to."
 */
export function pickSound(raw: unknown): { id: string; title: string; author: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const meta = (o.musicMeta ?? o.music ?? {}) as Record<string, unknown>;
  const id = String(meta.musicId ?? meta.id ?? '').trim();
  const title = String(meta.musicName ?? meta.title ?? meta.musicTitle ?? '').trim();
  const author = String(meta.musicAuthor ?? meta.authorName ?? meta.author ?? '').trim();
  if (!id && !title) return null;
  return { id: id || title.toLowerCase(), title: title || 'original audio', author };
}

function toInt(val: any): number {
  if (val == null) return 0;
  const n = typeof val === 'string' ? parseInt(val.replace(/,/g, ''), 10) : Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function toFloat(val: any): number {
  if (val == null) return 0;
  const n = typeof val === 'string' ? parseFloat(val.replace(/,/g, '')) : Number(val);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function unixToISO(ts: number): string {
  return new Date(ts * 1000).toISOString();
}

function parseDuration(iso: string | null | undefined): number | null {
  if (!iso) return null;
  // Handle ISO 8601 duration like "PT30S", "PT1M15S", "PT0H1M30S"
  const match = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!match) return null;
  const h = toInt(match[1]);
  const m = toInt(match[2]);
  const s = toInt(match[3]);
  const total = h * 3600 + m * 60 + s;
  return total > 0 ? total : null;
}

// ---------------------------------------------------------------------------
// TikTok Normalizer
// ---------------------------------------------------------------------------

export function normalizeTikTok(raw: any): NormalizedVideo {
  // clockworks/tiktok-scraper output shape: id, text, createTimeISO,
  // webVideoUrl, diggCount/playCount/etc. at the top level, plus nested
  // authorMeta and videoMeta objects. Fall back to the older TikAPI-style
  // author/stats/video shape in case of a future actor change.
  const id = raw.id || raw.videoId || raw.item_id || '';
  const author = raw.authorMeta || raw.author || {};
  const stats = raw.stats || {};
  const video = raw.videoMeta || raw.video || {};

  return {
    platform: 'tiktok',
    externalId: String(id),
    url: raw.webVideoUrl || `https://www.tiktok.com/@${author.name || author.uniqueId || author.username || 'unknown'}/video/${id}`,
    // Prefer originalCoverUrl over coverUrl. This field is persisted and is what
    // resolveThumbUrl() falls back to once thumbKey is null — after a retention
    // sweep, say.
    thumbnailUrl: video.originalCoverUrl || video.coverUrl || video.cover || video.originCover || raw.thumbnailUrl || '',
    creatorHandle: author.name || author.uniqueId || author.username || author.nickName || author.nickname || 'unknown',
    creatorFollowers: author.fans != null ? toInt(author.fans) : (author.followerCount != null ? toInt(author.followerCount) : null),
    caption: raw.text || raw.desc || raw.title || '',
    postedAt: raw.createTimeISO || (raw.createTime ? unixToISO(raw.createTime) : new Date().toISOString()),
    views: toInt(raw.playCount ?? stats.playCount),
    likes: toInt(raw.diggCount ?? stats.diggCount ?? stats.heartCount),
    comments: toInt(raw.commentCount ?? stats.commentCount),
    shares: toInt(raw.shareCount ?? stats.shareCount) || null,
    saves: toInt(raw.collectCount ?? stats.collectCount) || null,
    durationSec: video.duration ? toInt(video.duration) : null,
    transcript: null,
    transcriptSource: 'none',
    sound: pickSound(raw),
    raw,
  };
}

// ---------------------------------------------------------------------------
// Instagram Reels Normalizer
// ---------------------------------------------------------------------------

export function normalizeReels(raw: any): NormalizedVideo {
  const id = raw.id || raw.pk || raw.code || '';
  const user = raw.user || raw.owner || {};

  return {
    platform: 'reels',
    externalId: String(id),
    url: `https://www.instagram.com/reel/${id}/`,
    thumbnailUrl: raw.thumbnailUrl || raw.displayUrl || raw.imageVersions2?.candidates?.[0]?.url || '',
    creatorHandle: raw.username || user.username || 'unknown',
    creatorFollowers: (raw.followerCount ?? user.followerCount ?? user.follower_count) != null
      ? toInt(raw.followerCount ?? user.followerCount ?? user.follower_count)
      : null,
    caption: raw.caption || raw.text || raw.title || (raw.edge_media_to_caption?.edges?.[0]?.node?.text) || '',
    postedAt: raw.timestamp
      ? unixToISO(raw.timestamp)
      : raw.takenAt
        ? unixToISO(raw.takenAt)
        : new Date().toISOString(),
    views: toInt(raw.viewCount || raw.playCount || raw.videoViewCount),
    likes: toInt(raw.likeCount || raw.likes),
    comments: toInt(raw.commentCount || raw.comments),
    shares: toInt(raw.shareCount) || null,
    saves: toInt(raw.saveCount || raw.savedCount) || null,
    durationSec: raw.videoDuration != null ? toFloat(raw.videoDuration) : null,
    transcript: null,
    transcriptSource: 'none',
    sound: null,
    raw,
  };
}

// ---------------------------------------------------------------------------
// YouTube Shorts Normalizer
// ---------------------------------------------------------------------------

export function normalizeShorts(raw: any): NormalizedVideo {
  const id = raw.id || raw.videoId || raw.videoId?.videoId || '';
  const snippet = raw.snippet || {};
  const stats = raw.statistics || {};

  return {
    platform: 'shorts',
    externalId: String(id),
    url: `https://www.youtube.com/shorts/${id}`,
    thumbnailUrl: snippet.thumbnails?.maxres?.url
      || snippet.thumbnails?.high?.url
      || snippet.thumbnails?.medium?.url
      || snippet.thumbnails?.default?.url
      || '',
    // YouTube covers come from i.ytimg.com, which is stable and hotlinkable —
    // there is nothing to download into a KV store.
    creatorHandle: raw.channelTitle || snippet.channelTitle || raw.channel || 'unknown',
    creatorFollowers: raw.subscriberCount != null ? toInt(raw.subscriberCount) : null,
    caption: [snippet.title, snippet.description].filter(Boolean).join('\n\n'),
    postedAt: snippet.publishedAt || raw.publishedAt || new Date().toISOString(),
    views: toInt(stats.viewCount || raw.viewCount),
    likes: toInt(stats.likeCount || raw.likeCount),
    comments: toInt(stats.commentCount || raw.commentCount),
    shares: null,
    saves: null,
    durationSec: parseDuration(raw.duration || snippet.duration || raw.contentDetails?.duration),
    transcript: null,
    transcriptSource: 'none',
    sound: null,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export function normalizeVideo(platform: string, raw: any): NormalizedVideo {
  switch (platform) {
    case 'tiktok':
      return normalizeTikTok(raw);
    case 'reels':
    case 'instagram':
      return normalizeReels(raw);
    case 'shorts':
    case 'youtube':
      return normalizeShorts(raw);
    default:
      throw new Error(`Unknown platform for normalization: ${platform}`);
  }
}