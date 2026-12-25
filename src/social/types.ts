// Social post scheduler library (src/social/) — public types.
//
// Design reference: Postiz's provider contract (docs/postiz-reuse-research.md
// in slashloop-site), re-implemented from the platforms' official APIs. The
// library boundary: NOTHING here reads process.env or reaches for global
// singletons — every entry point takes its config/bindings as arguments, so
// the module stays liftable into an npm package or its own worker later.
//
// Publishing lifecycle (per provider):
//   postPending()    starts the possibly-irreversible upload, returns
//                    { status:'pending', pendingData } — callers persist
//                    pendingData in social_posts.pending_data.
//   checkPostStatus() asks the platform for the truth (poll while 'pending').
//   finalizePost()    performs the remaining mutations (stream the YouTube
//                    bytes, publish IG containers, set thumbnails) — guarded
//                    so a retry can never duplicate a post.

export type ProviderId = 'tiktok' | 'youtube' | 'instagram' | 'threads' | 'pinterest' | 'facebook';

export interface MediaContent {
  type: 'image' | 'video';
  /** Publicly reachable URL (R2 public route or external). TikTok photos and
   *  every Instagram container are pulled from this URL by the platform. */
  url: string;
  alt?: string;
  thumbnail?: string;
  /** true = pending metadata scrub (re-captured before publishing); the
   *  engine replaces url + clears the flag as it processes each item. */
  scrub?: boolean;
}

export interface PostDetails {
  message: string;
  settings: Record<string, unknown>;
  media: MediaContent[];
}

export type PendingData = Record<string, unknown>;

/** postPending result: always 'pending' — the engine polls from here. */
export interface PostResponse {
  pendingData: PendingData;
}

export type PendingCheck =
  | { status: 'pending'; pendingData: PendingData }
  | { status: 'ready'; pendingData: PendingData }
  | { status: 'completed'; postId: string; releaseUrl: string }
  /** Delivered as a draft the user still has to post in the platform's app
   *  (TikTok inbox). `releaseUrl` is where they finish it; `pendingData` keeps
   *  what draftStatus needs to find the post once it is live. */
  | { status: 'inbox'; pendingData: PendingData; releaseUrl: string };

/** What became of a draft the user finishes in the platform's app. */
export type DraftStatus =
  /** Posted. `id`/`permalink` are absent when the platform does not name the post (a private one). */
  | { state: 'posted'; id?: string; permalink?: string }
  /** Still waiting in the app. */
  | { state: 'waiting' }
  /** The platform no longer answers for this draft. */
  | { state: 'unknown' };

/** A per-post destination inside a connected account (a Pinterest board).
 *  Providers that need one implement listDestinations and require the chosen
 *  id in post.settings. */
export interface Destination {
  id: string;
  name: string;
}

/** Who the token belongs to, as the platform reports it right now. */
export interface AccountProfile {
  internalId: string;
  name: string;
  profile: string;
  picture?: string;
  /** Instagram: follower count and account_type as /me reports them — what
   *  Trial Reel eligibility is decided from (trial-reels.ts). Absent = not reported. */
  followers?: number;
  accountType?: string;
}

export interface AuthTokenDetails extends AccountProfile {
  accessToken: string;
  refreshToken?: string;
  /** Seconds until expiry (platform-reported); the store converts to an epoch. */
  expiresIn?: number;
  /** More accounts the same consent granted (Facebook: every Page picked in
   *  the dialog) — the callback stores each as its own integration. */
  otherAccounts?: AuthTokenDetails[];
}

/** Everything a provider method may need. `post` is the DB row reduced to
 *  what providers touch — no SQL types leak into this module. */
export interface ProviderPostContext {
  token: string;
  post: PostDetails & { id: string };
  integration: { internalId: string; profile: string };
  pendingData?: PendingData;
}

export interface SocialProvider {
  identifier: ProviderId;
  name: string;
  scopes: string[];
  /** Registry calls this once per construction with the full config; providers
   *  needing app credentials at post-time (Instagram's graph version) store
   *  what they need here instead of threading cfg through every method. */
  configure?(cfg: SocialConfig): void;
  generateAuthUrl(cfg: SocialConfig, redirectUri: string, state: string): Promise<string>;
  authenticate(cfg: SocialConfig, code: string, redirectUri: string, verifier?: string): Promise<AuthTokenDetails>;
  refreshToken(cfg: SocialConfig, refreshToken: string): Promise<AuthTokenDetails>;
  /** Destinations the composer must choose from before scheduling (Pinterest
   *  boards). Absent = the account itself is the only destination. */
  listDestinations?(cfg: SocialConfig, token: string, integration: { internalId: string; profile: string }): Promise<Destination[]>;
  /** Returns true or a human-readable reason the post is invalid for this platform. */
  checkValidity(post: PostDetails): string | true;
  postPending(ctx: ProviderPostContext): Promise<PostResponse>;
  checkPostStatus(ctx: ProviderPostContext): Promise<PendingCheck>;
  finalizePost?(ctx: ProviderPostContext): Promise<PendingCheck>;
  /** Replace the cover/thumbnail of an already-published post. Absent = the
   *  platform has no API for it (Instagram Reels, TikTok, Threads, Pinterest). */
  setThumbnail?(ctx: ThumbnailContext): Promise<void>;
  /** Lifetime counters for a published post. Absent = the platform exposes
   *  none to our scopes; the metrics tick never selects the provider. */
  fetchMetrics?(ctx: MetricsContext): Promise<PostMetrics>;
  /** The account's latest posts, newest first — how a post the user made by
   *  hand is found (manual-lookup.ts). Absent = no lookup on this platform. */
  recentPosts?(ctx: RecentPostsContext): Promise<RecentPost[]>;
  /** Whether a draft sent to the platform's inbox (PendingCheck 'inbox') has
   *  been posted by the user — manual-lookup.ts asks before it matches by caption. */
  draftStatus?(ctx: { token: string; pendingData: PendingData; integration: { internalId: string; profile: string } }): Promise<DraftStatus>;
  /** The account's current handle/name/avatar (the platform's /me) — how a
   *  rename reaches the stored row between token refreshes (profile-sync.ts). */
  fetchProfile?(cfg: SocialConfig, token: string): Promise<AccountProfile>;
}

export interface RecentPostsContext {
  token: string;
  integration: { internalId: string; profile: string };
}

export interface RecentPost {
  /** The platform's media/post id — becomes social_posts.release_id. */
  id: string;
  permalink: string;
  /** Unix seconds. */
  publishedAt: number;
  /** Caption / post text ('' when none). */
  text: string;
  /** A separate title (YouTube), matched like the caption. */
  title?: string;
}

export interface ThumbnailContext {
  token: string;
  /** social_posts.release_id — the platform's video id. */
  releaseId: string;
  /** Public image URL. */
  thumbnailUrl: string;
}

/** Post counters, one social_posts column each (0026 + 0027 migrations).
 *  Each platform fills the subset it reports — see the providers' fetchMetrics. */
export const METRIC_KEYS = ['views', 'likes', 'comments', 'shares', 'saves', 'reposts', 'quotes', 'reach', 'clicks'] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

/** Watch-retention figures stored on social_posts (0030 migration). */
export interface PostRetention {
  engagedViews: number | null;
  /** averageViewPercentage, 0-100. */
  avgViewPercentage: number | null;
  avgViewDurationSecs: number | null;
  /** engagedViews / views, 0-1 — Studio's "stayed to watch". */
  stayedToWatch: number | null;
  /** audienceWatchRatio sampled across elapsedVideoTimeRatio 0→1. */
  curve: number[] | null;
}

/** Counters a platform reported; omitted = not available for this post. */
export type PostMetrics = Partial<Record<MetricKey, number>> & {
  /** YouTube only: Analytics-API retention (yt-analytics.readonly); absent = not reported. */
  retention?: PostRetention;
  /** Instagram only: 'ok', or why the insights call (views/reach/saves/shares) returned nothing. */
  insightsStatus?: string;
};

export interface MetricsContext {
  token: string;
  /** social_posts.release_id — the platform's post/media/video id. */
  releaseId: string;
  releaseUrl: string | null;
  integration: { internalId: string; profile: string };
  /** Unix seconds the post went live — Pinterest's analytics window starts here. */
  publishedAt?: number;
}

export interface SocialConfig {
  /** videoList: the app is approved for the video.list scope — connect asks
   *  for it, and the account's videos are listed and their counters read. */
  tiktok?: { clientId: string; clientSecret: string; videoList?: boolean };
  youtube?: { clientId: string; clientSecret: string };
  instagram?: { clientId: string; clientSecret: string; graphVersion?: string };
  threads?: { clientId: string; clientSecret: string };
  pinterest?: { clientId: string; clientSecret: string };
  /** Facebook Pages: the parent Facebook app (not the Instagram app) and the
   *  Facebook Login for Business configuration the consent dialog uses. */
  facebook?: { clientId: string; clientSecret: string; configId: string; graphVersion?: string };
  /** Cloudflare Stream credentials for the metadata scrub (video re-encode).
   *  Absent = video scrubbing fails fast with a setup message. */
  scrub?: { accountId: string; token: string };
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: () => number;
}

export interface SocialIntegrationRow {
  id: string;
  owner_id: string;
  provider: ProviderId;
  internal_id: string;
  profile: string | null;
  name: string | null;
  picture: string | null;
  token: string;
  refresh_token: string | null;
  token_expires_at: number | null;
  refresh_needed: number;
  disabled: number;
  error: string | null;
  /** JSON string[] (lane:<name>, primary); NULL = no tags. */
  tags?: string | null;
  /** Instagram: result of the last insights call — 'ok', an unavailability reason code, or NULL = not synced yet. */
  insights_status?: string | null;
  /** Pinterest: board a post lands on when its settings carry no boardId; NULL = none set. */
  default_board_id?: string | null;
  /** Unix seconds of the last handle/name/avatar re-read from the platform; NULL = never. */
  profile_synced_at?: number | null;
  profile_sync_misses?: number;
  /** Own-post discovery (discovery.ts): publish time up to which the account's posts were
   *  considered (NULL = never ran), and when it is listed next (NULL = due now). */
  discovery_cursor?: number | null;
  discovery_next_at?: number | null;
  /** Instagram: follower count / account_type last read from /me (0038 migration); NULL = not read yet. */
  followers?: number | null;
  account_type?: string | null;
}

export interface SocialRotationRow {
  id: string;
  owner_id: string;
  name: string;
  /** JSON string[], ordered. */
  lanes: string;
  anchor_monday: string;
  period_days: number;
  timezone: string;
  created_at: number;
  updated_at: number;
}

export interface SocialPostRow {
  id: string;
  group_id: string;
  owner_id: string;
  integration_id: string;
  provider: ProviderId;
  /** MANUAL = the user posts it themselves: the engine never claims it, the
   *  calendar shows it at publish_date as "posted manually". */
  state: 'QUEUE' | 'PROCESSING' | 'PUBLISHED' | 'ERROR' | 'DRAFT' | 'SCRUB' | 'MANUAL';
  publish_date: number;
  content: string;
  settings: string | null;
  media: string | null;
  pending_data: string | null;
  release_id: string | null;
  release_url: string | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  /** Metrics columns (0026/0027 migrations, METRIC_KEYS); NULL until synced. */
  published_at?: number | null;
  views?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  saves?: number | null;
  reposts?: number | null;
  quotes?: number | null;
  reach?: number | null;
  clicks?: number | null;
  engaged_views?: number | null;
  avg_view_pct?: number | null;
  avg_view_secs?: number | null;
  stayed_to_watch?: number | null;
  retention_curve?: string | null;
  metrics_synced_at?: number | null;
  metrics_next_at?: number | null;
  metrics_error?: string | null;
  /** 0039: when the platform confirmed the post deleted (metrics.ts); NULL = live. */
  deleted_at?: number | null;
  /** 0039, MANUAL rows: JSON SuggestionState (suggestions.ts). */
  suggestion?: string | null;
  /** Joined from social_integrations on calendar reads (store.listPostsInRange/listDrafts). */
  account_name?: string | null;
  account_profile?: string | null;
  account_picture?: string | null;
  account_tags?: string | null;
}
