// Facebook Pages client — written from Meta's official Pages API and
// Facebook Login for Business docs (developers.facebook.com/docs/pages-api,
// /docs/facebook-login/facebook-login-for-business).
//
// Connected account = one Facebook Page, not the person. Meta has no API that
// posts to a personal profile (publish_actions was removed in 2018), so the
// login only borrows the person's grant to list the Pages they manage; each
// granted Page becomes its own social_integrations row with its own Page
// access token. A person who grants several Pages in the consent dialog gets
// them all at once (AuthTokenDetails.otherAccounts).
//
// Login: the slashloop Meta app is a Business-type app, so the dialog takes a
// Facebook Login for Business config_id instead of a `scope` list. The config
// ("Slashloop Page publishing", user access token) carries pages_show_list,
// pages_read_engagement and pages_manage_posts.
//
// Token model: code → short-lived user token (~1h) → long-lived user token
// (~60d) → /me/accounts. A Page token read with a long-lived user token has
// no expiry, so nothing is stored to refresh. It dies when the person removes
// the app, loses the Page role or changes their password (error 190), and
// then the Page must be reconnected.
//
// Publishing: text → /{page}/feed, one photo → /{page}/photos, several photos
// → unpublished /photos uploads attached to one /feed post, one video →
// /{page}/videos (processed asynchronously; checkPostStatus polls it). Each
// of these posts in the postPending call itself — the engine's only
// irreversible step — and the later steps only read.

import { BadBodyError, RefreshTokenError, TransientProviderError } from '../errors.js';
import { assertPublicHttpUrl, providerFetch } from '../fetch.js';
import { metaTime, num } from '../metrics-util.js';
import type { AccountProfile, AuthTokenDetails, MetricsContext, PendingCheck, PostDetails, PostMetrics, PostResponse, ProviderId, ProviderPostContext, RecentPost, RecentPostsContext, SocialConfig, SocialProvider } from '../types.js';

const DIALOG = 'https://www.facebook.com';
const GRAPH = 'https://graph.facebook.com';
const SITE = 'https://www.facebook.com';
/** Photos per multi-photo post — Meta documents no hard cap; keep it sane. */
const MAX_PHOTOS = 10;
/** Page task that allows creating posts as the Page. */
const CREATE_CONTENT = 'CREATE_CONTENT';

// Prefix connect-flow failures with the step that failed, so the logs say
// which call Meta refused (same convention as the Instagram provider).
async function step<T>(label: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof TransientProviderError) throw new TransientProviderError(`${label}: ${err.message}`, err.detail);
    if (err instanceof BadBodyError) throw new BadBodyError(`${label}: ${err.message}`, err.detail);
    throw err;
  }
}

function isVideo(media: { type: string; url: string }): boolean {
  return media.type === 'video' || /\.(mp4|mov)(\?|$)/i.test(media.url);
}

/** Meta answers permalink_url for videos as a path ("/page/videos/1/"). */
export function absoluteFacebookUrl(link: string | undefined): string {
  if (!link) return '';
  return link.startsWith('/') ? `${SITE}${link}` : link;
}

interface PageRow {
  id?: string;
  name?: string;
  username?: string;
  access_token?: string;
  tasks?: string[];
  picture?: { data?: { url?: string } };
}

type Pending =
  | { kind: 'post'; postId: string }
  | { kind: 'video'; videoId: string };

export class FacebookProvider implements SocialProvider {
  identifier: ProviderId = 'facebook';
  name = 'Facebook Page';
  // Informational: Facebook Login for Business ignores `scope` and grants
  // what the configuration (config_id) lists.
  scopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];

  private graphVersion = 'v21.0';

  configure(cfg: SocialConfig): void {
    this.graphVersion = cfg.facebook?.graphVersion ?? this.graphVersion;
  }

  classify = (body: string, status: number): 'refresh-token' | 'reconnect' | 'bad-body' | 'retry' | undefined => {
    try {
      const parsed = JSON.parse(body) as { error?: { code?: number; error_subcode?: number; is_transient?: boolean } };
      const code = parsed?.error?.code;
      if (code === 190 || code === 102) return 'refresh-token'; // Page token invalidated
      if (code === 4 || code === 17 || code === 32 || code === 613) return 'retry'; // rate limits
      if (code === 10 || code === 200) return 'reconnect'; // permission missing or revoked
      if (parsed?.error?.is_transient) return 'retry';
    } catch {
      /* non-JSON body */
    }
    if (status === 401) return 'refresh-token';
    return status >= 500 ? 'retry' : status >= 400 ? 'bad-body' : undefined;
  };

  async generateAuthUrl(cfg: SocialConfig, redirectUri: string, state: string): Promise<string> {
    this.configure(cfg);
    const app = cfg.facebook;
    if (!app?.clientId || !app.configId) throw new BadBodyError('Facebook app is not configured');
    const params = new URLSearchParams({
      client_id: app.clientId,
      config_id: app.configId,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      override_default_response_type: 'true',
    });
    return `${DIALOG}/${this.graphVersion}/dialog/oauth?${params.toString()}`;
  }

  async authenticate(cfg: SocialConfig, code: string, redirectUri: string): Promise<AuthTokenDetails> {
    this.configure(cfg);
    const app = cfg.facebook;
    if (!app?.clientId || !app.clientSecret) throw new BadBodyError('Facebook app is not configured');

    const short = await step('code exchange', this.graphGet<{ access_token?: string }>('/oauth/access_token', {
      client_id: app.clientId,
      client_secret: app.clientSecret,
      redirect_uri: redirectUri,
      code,
    }));
    if (!short.access_token) throw new BadBodyError('code exchange: Facebook did not return an access token');

    const long = await step('long-lived token exchange', this.graphGet<{ access_token?: string }>('/oauth/access_token', {
      grant_type: 'fb_exchange_token',
      client_id: app.clientId,
      client_secret: app.clientSecret,
      fb_exchange_token: short.access_token,
    }));
    if (!long.access_token) throw new BadBodyError('long-lived token exchange: Facebook did not return a token');

    const pages = await step('page lookup', this.graphGet<{ data?: PageRow[] }>('/me/accounts', {
      fields: 'id,name,username,access_token,tasks,picture{url}',
      limit: '100',
      access_token: long.access_token,
    }));
    const accounts = (pages.data ?? [])
      .filter((p) => p.id && p.access_token && (!p.tasks || p.tasks.includes(CREATE_CONTENT)))
      .map((p) => pageAccount(p));
    if (!accounts.length) {
      throw new BadBodyError('No Facebook Page you can post to was granted — pick at least one Page in the Facebook dialog');
    }
    const [first, ...rest] = accounts;
    return { ...first!, otherAccounts: rest };
  }

  async refreshToken(): Promise<AuthTokenDetails> {
    // Page tokens have no expiry and no refresh grant: an invalid one means
    // the person must log in again.
    throw new RefreshTokenError('Facebook Page access was lost — please reconnect this Page');
  }

  async fetchProfile(_cfg: SocialConfig, token: string): Promise<AccountProfile> {
    const page = await this.graphGet<PageRow>('/me', { fields: 'id,name,username,picture{url}', access_token: token });
    if (!page.id) throw new BadBodyError('Facebook did not return the Page');
    const { accessToken: _token, ...profile } = pageAccount({ ...page, access_token: token });
    return profile;
  }

  checkValidity(post: PostDetails): string | true {
    const media = post.media ?? [];
    const videos = media.filter(isVideo);
    if (!media.length && !post.message.trim()) return 'Facebook posts need text, photos or a video';
    if (videos.length > 1) return 'Facebook Page posts take one video at a time';
    if (videos.length && media.length > 1) return 'Facebook Page posts cannot mix a video with photos';
    if (media.length > MAX_PHOTOS) return `Facebook Page posts take at most ${MAX_PHOTOS} photos`;
    return true;
  }

  async postPending(ctx: ProviderPostContext): Promise<PostResponse> {
    const pageId = ctx.integration.internalId;
    const message = ctx.post.message;
    const media = ctx.post.media ?? [];

    if (!media.length) {
      const created = await this.graphPost<{ id?: string }>(`/${pageId}/feed`, { message, access_token: ctx.token }, { publishes: true });
      if (!created.id) throw new BadBodyError('Facebook did not create the post');
      return { pendingData: { kind: 'post', postId: String(created.id) } satisfies Pending };
    }

    const [only] = media;
    if (media.length === 1 && only && isVideo(only)) {
      const params: Record<string, string> = { file_url: assertPublicHttpUrl(only.url, 'video'), access_token: ctx.token };
      if (message.trim()) params.description = message;
      if (only.thumbnail) params.thumb = assertPublicHttpUrl(only.thumbnail, 'cover image');
      const created = await this.graphPost<{ id?: string }>(`/${pageId}/videos`, params, { publishes: true, timeoutMs: 120_000 });
      if (!created.id) throw new BadBodyError('Facebook did not accept the video');
      return { pendingData: { kind: 'video', videoId: String(created.id) } satisfies Pending };
    }

    if (media.length === 1 && only) {
      const params: Record<string, string> = { url: assertPublicHttpUrl(only.url, 'photo'), access_token: ctx.token };
      if (message.trim()) params.message = message;
      if (only.alt?.trim()) params.alt_text_custom = only.alt.trim();
      const created = await this.graphPost<{ id?: string; post_id?: string }>(`/${pageId}/photos`, params, { publishes: true });
      const postId = created.post_id ?? created.id;
      if (!postId) throw new BadBodyError('Facebook did not create the photo post');
      return { pendingData: { kind: 'post', postId: String(postId) } satisfies Pending };
    }

    // Several photos: upload each unpublished (invisible until attached),
    // then publish them together as one feed post.
    const photoIds: string[] = [];
    for (const item of media) {
      const params: Record<string, string> = { url: assertPublicHttpUrl(item.url, 'photo'), published: 'false', access_token: ctx.token };
      if (item.alt?.trim()) params.alt_text_custom = item.alt.trim();
      const uploaded = await this.graphPost<{ id?: string }>(`/${pageId}/photos`, params);
      if (!uploaded.id) throw new BadBodyError('Facebook did not accept a photo');
      photoIds.push(String(uploaded.id));
    }
    const feed: Record<string, string> = { access_token: ctx.token };
    if (message.trim()) feed.message = message;
    photoIds.forEach((id, i) => {
      feed[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id });
    });
    const created = await this.graphPost<{ id?: string }>(`/${pageId}/feed`, feed, { publishes: true });
    if (!created.id) throw new BadBodyError('Facebook did not create the photo post');
    return { pendingData: { kind: 'post', postId: String(created.id) } satisfies Pending };
  }

  async checkPostStatus(ctx: ProviderPostContext): Promise<PendingCheck> {
    const pending = ctx.pendingData as Pending | undefined;
    if (pending?.kind === 'post' && pending.postId) return { status: 'ready', pendingData: { ...ctx.pendingData } };
    if (pending?.kind !== 'video' || !pending.videoId) throw new BadBodyError('Facebook pending state is missing its post id');

    let video: { status?: { video_status?: string; processing_progress?: number } };
    try {
      video = await this.graphGet(`/${pending.videoId}`, { fields: 'status', access_token: ctx.token });
    } catch (err) {
      // A failed poll must not fail the post — the video may be live already.
      if (err instanceof BadBodyError && !(err instanceof TransientProviderError)) throw err;
      if (err instanceof RefreshTokenError) throw err;
      return { status: 'pending', pendingData: { ...ctx.pendingData } };
    }
    const state = video.status?.video_status;
    if (state === 'error') throw new BadBodyError('Facebook could not process the video');
    if (state === 'ready') return { status: 'ready', pendingData: { ...ctx.pendingData } };
    return { status: 'pending', pendingData: { ...ctx.pendingData } };
  }

  async finalizePost(ctx: ProviderPostContext): Promise<PendingCheck> {
    const pending = ctx.pendingData as Pending | undefined;
    const id = pending?.kind === 'video' ? pending.videoId : pending?.kind === 'post' ? pending.postId : undefined;
    if (!id) throw new BadBodyError('Facebook pending state is missing its post id');
    const fallback = `${SITE}/${ctx.integration.profile || ctx.integration.internalId}`;
    const permalink = await this.graphGet<{ permalink_url?: string }>(`/${id}`, { fields: 'permalink_url', access_token: ctx.token })
      .then((r) => absoluteFacebookUrl(r.permalink_url))
      .catch(() => '');
    return { status: 'completed', postId: id, releaseUrl: permalink || fallback };
  }

  /** Reactions and comments for any post or video (pages_read_engagement);
   *  shares exist on feed posts only — their ids are "{page}_{post}". */
  async fetchMetrics(ctx: MetricsContext): Promise<PostMetrics> {
    const isPost = ctx.releaseId.includes('_');
    const fields = ['reactions.summary(total_count).limit(0)', 'comments.summary(total_count).limit(0)', ...(isPost ? ['shares'] : [])];
    const res = await this.graphGet<{
      reactions?: { summary?: { total_count?: unknown } };
      comments?: { summary?: { total_count?: unknown } };
      shares?: { count?: unknown };
    }>(`/${ctx.releaseId}`, { fields: fields.join(','), access_token: ctx.token });
    const metrics: PostMetrics = {
      likes: num(res.reactions?.summary?.total_count),
      comments: num(res.comments?.summary?.total_count),
    };
    if (isPost) metrics.shares = num(res.shares?.count);
    return metrics;
  }

  /** The Page's latest 50 posts — how a post made by hand is found. */
  async recentPosts(ctx: RecentPostsContext): Promise<RecentPost[]> {
    const res = await this.graphGet<{ data?: Array<{ id?: string; permalink_url?: string; created_time?: string; message?: string }> }>(
      `/${ctx.integration.internalId}/posts`,
      { fields: 'id,permalink_url,created_time,message', limit: '50', access_token: ctx.token },
    );
    return (res.data ?? []).flatMap((p) => {
      const publishedAt = metaTime(p.created_time);
      const permalink = absoluteFacebookUrl(p.permalink_url);
      return p.id && permalink && publishedAt !== null ? [{ id: String(p.id), permalink, publishedAt, text: p.message ?? '' }] : [];
    });
  }

  private async graphGet<T = Record<string, any>>(path: string, params: Record<string, string>): Promise<T> {
    const query = new URLSearchParams(params).toString();
    const response = await providerFetch(`${GRAPH}/${this.graphVersion}${path}?${query}`, { classify: this.classify });
    return (await response.json()) as T;
  }

  /** `publishes`: the call makes the post live, so it is never re-sent — a
   *  timed-out attempt may have posted, and a retry would post it twice. */
  private async graphPost<T = Record<string, any>>(
    path: string,
    params: Record<string, string>,
    opts: { publishes?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    const response = await providerFetch(`${GRAPH}/${this.graphVersion}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      classify: this.classify,
      ...(opts.publishes ? { maxRetries: 0 } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    return (await response.json()) as T;
  }
}

function pageAccount(page: PageRow): AuthTokenDetails {
  const internalId = String(page.id);
  return {
    accessToken: String(page.access_token),
    internalId,
    name: page.name ?? 'Facebook Page',
    profile: page.username ?? internalId,
    picture: page.picture?.data?.url,
  };
}
