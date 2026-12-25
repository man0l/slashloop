// TikTok Content Posting API client — rewritten from the official docs
// (open.tiktokapis.com), using Postiz's tiktok.provider.ts as a behavioral
// cross-check only (AGPL — no code copied).
//
// Flow (video): /inbox/video/init/ (draft upload, video.upload scope)
// returns publish_id + upload_url; the video bytes are PUT to upload_url in chunks with Content-Range (5MB–64MB chunk rules);
// publishing completes asynchronously → poll /status/fetch/ until
// PUBLISH_COMPLETE. Flow (photos): PULL_FROM_URL only — the platform fetches
// the public image URLs itself, and only from a domain or URL prefix verified
// in the developer app (URL properties). verifiedPhotoUrl() moves every photo
// onto that host first.

import { BadBodyError, MetricsUnavailableError, PostGoneError, ReconnectError, RefreshTokenError } from '../errors.js';
import { assertPublicHttpUrl, extractMessage, fetchMediaRange, fetchMediaSize, providerFetch } from '../fetch.js';
import { mediaFetch } from '../../lib/worker-fetch.js';
import { UploadError, storeSocialMediaFromUrl } from '../media-upload.js';
import { num } from '../metrics-util.js';
import type { AccountProfile, AuthTokenDetails, MetricsContext, PendingCheck, PostDetails, PostMetrics, PostResponse, ProviderId, ProviderPostContext, RecentPost, RecentPostsContext, SocialConfig, SocialProvider } from '../types.js';

const API = 'https://open.tiktokapis.com/v2';

/** Marks the stored refresh token of an account connected through the Sandbox
 *  app: TikTok only refreshes a token with the client that issued it. */
const SANDBOX_PREFIX = 'sandbox:';

/** The id is an int64 — JSON.parse would round it, so it is read off the raw
 *  text. The misspelling is TikTok's. */
export function publicPostId(body: string): string | null {
  return /"publicaly_available_post_id"\s*:\s*\[\s*"?(\d+)/.exec(body)?.[1] ?? null;
}

/** A photo URL TikTok will accept for PULL_FROM_URL: one on the thumbs
 *  bucket's public base, which must be a host under the domain verified in
 *  the TikTok developer app. Anything else (a render host, or the r2.dev URL
 *  stored on posts made before the base moved) is copied into the bucket. */
export async function verifiedPhotoUrl(url: string): Promise<string> {
  assertPublicHttpUrl(url, 'photo');
  const base = (process.env.R2_THUMB_PUBLIC_BASE || process.env.R2_PUBLIC_BASE || '').replace(/\/$/, '');
  if (!base || url.startsWith(`${base}/`)) return url;
  try {
    return (await storeSocialMediaFromUrl(url, mediaFetch as typeof fetch)).url;
  } catch (err) {
    if (err instanceof UploadError) throw new BadBodyError(`Could not copy a photo to the media host: ${err.message}`, url);
    throw err;
  }
}

export class TikTokProvider implements SocialProvider {
  identifier: ProviderId = 'tiktok';
  name = 'TikTok';
  // Drafts-only: uploads land in the creator's TikTok inbox for review —
  // Direct Post is deliberately off (no video.publish scope requested).
  scopes = ['user.info.basic', 'video.upload'];

  /** Chunk rules: TikTok accepts a single chunk up to 64MB; bigger files go
   *  out as 10MB chunks with the remainder riding in the final PUT. */
  static readonly MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  static readonly CHUNK_SIZE = 10 * 1024 * 1024;

  chunkPlan(videoSize: number): { chunkSize: number; totalChunkCount: number } {
    if (videoSize <= TikTokProvider.MAX_SINGLE_CHUNK) return { chunkSize: videoSize, totalChunkCount: 1 };
    return { chunkSize: TikTokProvider.CHUNK_SIZE, totalChunkCount: Math.floor(videoSize / TikTokProvider.CHUNK_SIZE) };
  }

  classify = (body: string, _status: number): 'refresh-token' | 'reconnect' | 'bad-body' | 'retry' | undefined => {
    if (body.includes('access_token_invalid')) return 'refresh-token';
    if (body.includes('reached_active_user_cap')) return 'reconnect';
    if (body.includes('rate_limit_exceeded')) return 'retry';
    if (
      body.includes('spam_risk') ||
      body.includes('privacy_level_option_mismatch') ||
      body.includes('unaudited_client_can_only_post_to_private_accounts') ||
      body.includes('invalid_params') ||
      body.includes('file_format_check_failed') ||
      body.includes('scope_not_authorized') ||
      body.includes('scope_permission_missed')
    ) {
      return 'bad-body';
    }
    return undefined;
  };

  async generateAuthUrl(cfg: SocialConfig, redirectUri: string, state: string): Promise<string> {
    const key = cfg.tiktok?.clientId;
    if (!key) throw new BadBodyError('TikTok app is not configured');
    // video.list (post stats) is only grantable on the Sandbox app until TikTok
    // approves it; the live app must not ask for it before that.
    const scopes = cfg.tiktok?.sandbox ? [...this.scopes, 'video.list'] : this.scopes;
    const params = new URLSearchParams({
      client_key: key,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      scope: scopes.join(','),
      // TikTok's web flow uses `state` as the code_verifier at exchange time
      // (no S256 challenge) — mirror of the behavior proven against the live
      // API; the token exchange below always sends code_verifier=state.
      code_verifier: state,
      // Always show the consent page. Without it TikTok silently re-links the
      // signed-in account, so a user can't switch account to add a second one.
      disable_auto_auth: '1',
    });
    return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
  }

  async authenticate(cfg: SocialConfig, code: string, redirectUri: string, verifier?: string): Promise<AuthTokenDetails> {
    // TikTok's web flow treats the authorize-time `state` as the PKCE
    // verifier at exchange time (no S256 challenge) — the API layer passes
    // the state it generated through `verifier`.
    const token = await this.tokenRequest(cfg, {
      code,
      grant_type: 'authorization_code',
      code_verifier: verifier || code,
      redirect_uri: redirectUri,
    });
    if (cfg.tiktok?.sandbox && token.refresh_token) token.refresh_token = SANDBOX_PREFIX + token.refresh_token;
    return this.withUserInfo(token);
  }

  async refreshToken(cfg: SocialConfig, refreshToken: string): Promise<AuthTokenDetails> {
    const sandbox = refreshToken.startsWith(SANDBOX_PREFIX);
    const token = await this.tokenRequest(sandbox ? { tiktok: cfg.tiktokSandbox } : cfg, {
      grant_type: 'refresh_token',
      refresh_token: sandbox ? refreshToken.slice(SANDBOX_PREFIX.length) : refreshToken,
    });
    if (sandbox && token.refresh_token) token.refresh_token = SANDBOX_PREFIX + token.refresh_token;
    return this.withUserInfo(token);
  }

  private async tokenRequest(
    cfg: SocialConfig,
    body: Record<string, string> & { code?: string; code_verifier?: string },
  ): Promise<{ access_token: string; refresh_token?: string; expires_in?: number; open_id?: string }> {
    const clientId = cfg.tiktok?.clientId;
    const clientSecret = cfg.tiktok?.clientSecret;
    if (!clientId || !clientSecret) throw new BadBodyError('TikTok app is not configured');

    const response = await providerFetch(`${API}/oauth/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: clientId, client_secret: clientSecret, ...body }).toString(),
      classify: this.classify,
    });
    const parsed = (await response.json()) as Record<string, any>;
    if (!parsed?.access_token) {
      const message = parsed?.error || parsed?.message || 'TikTok token exchange failed';
      if (String(message).includes('invalid_access_token')) throw new RefreshTokenError();
      throw new BadBodyError(String(message));
    }
    return parsed as { access_token: string; refresh_token?: string; expires_in?: number; open_id?: string };
  }

  async fetchProfile(_cfg: SocialConfig, token: string): Promise<AccountProfile> {
    return this.withUserInfo({ access_token: token });
  }

  /** One video.list-scoped read. Accounts connected without the scope get
   *  MetricsUnavailableError: nothing is wrong with their credentials. */
  private async videos(token: string, path: 'list' | 'query', fields: string, body: unknown): Promise<Array<Record<string, any>>> {
    try {
      const res = await providerFetch(`${API}/video/${path}/?fields=${fields}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        classify: this.classify,
      }).then((r) => r.json() as Promise<Record<string, any>>);
      return res?.data?.videos ?? [];
    } catch (err) {
      if (err instanceof BadBodyError && /scope_not_authorized|scope_permission_missed/.test(`${err.message} ${err.detail ?? ''}`)) {
        throw new MetricsUnavailableError('TikTok stats need the video.list permission — reconnect the account to grant it');
      }
      throw err;
    }
  }

  /** The account's latest 20 public videos (video.list). */
  async recentPosts(ctx: RecentPostsContext): Promise<RecentPost[]> {
    const videos = await this.videos(ctx.token, 'list', 'id,create_time,share_url,video_description,title', { max_count: 20 });
    return videos.flatMap((v) => {
      const publishedAt = num(v.create_time);
      if (!v.id || publishedAt === undefined) return [];
      const text = String(v.video_description || v.title || '');
      return [{ id: String(v.id), permalink: String(v.share_url ?? '').split('?')[0], publishedAt, text }];
    });
  }

  /** Lifetime counters of one public video (video.list). */
  async fetchMetrics(ctx: MetricsContext): Promise<PostMetrics> {
    // Inbox uploads keep their publish_id until discovery finds the posted video.
    if (!/^\d+$/.test(ctx.releaseId)) throw new MetricsUnavailableError('Draft not posted on TikTok yet');
    const [video] = await this.videos(ctx.token, 'query', 'id,view_count,like_count,comment_count,share_count', { filters: { video_ids: [ctx.releaseId] } });
    if (!video) throw new PostGoneError('TikTok returned no public video for this post (deleted or private?)');
    return { views: num(video.view_count), likes: num(video.like_count), comments: num(video.comment_count), shares: num(video.share_count) };
  }

  async publishedDraftId(token: string, publishId: string): Promise<string | null> {
    const res = await providerFetch(`${API}/post/publish/status/fetch/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ publish_id: publishId }),
      classify: this.classify,
    });
    return publicPostId(await res.text());
  }

  private async withUserInfo(token: { access_token: string; refresh_token?: string; expires_in?: number; open_id?: string }): Promise<AuthTokenDetails> {
    // Only user.info.basic fields: `username` needs user.info.profile, which we
    // don't request — asking for it fails the whole call (scope_not_authorized).
    const info = await providerFetch(`${API}/user/info/?fields=open_id,display_name,avatar_url`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
      classify: this.classify,
    }).then((r) => r.json() as Promise<Record<string, any>>);

    const user = info?.data?.user ?? {};
    const openId = String(user.open_id ?? token.open_id ?? '').replace(/-/g, '');
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      // TikTok access tokens last ~24h; refresh well before.
      expiresIn: token.expires_in ?? 23 * 3600,
      internalId: openId,
      name: user.display_name || 'TikTok account',
      profile: user.display_name || openId,
      picture: user.avatar_url,
    };
  }

  checkValidity(post: PostDetails): string | true {
    if (!post.media?.length) return 'TikTok posts need a video or photo(s)';
    const hasVideo = post.media.some((m) => m.url.toLowerCase().includes('.mp4'));
    if (hasVideo && post.media.length > 1) return 'TikTok takes one video, or photos only';
    return true;
  }

  async postPending(ctx: ProviderPostContext): Promise<PostResponse> {
    const isVideo = ctx.post.media[0]?.url.toLowerCase().includes('.mp4');

    if (isVideo) {
      const videoSize = await fetchMediaSize(ctx.post.media[0].url);
      const { chunkSize, totalChunkCount } = this.chunkPlan(videoSize);

      // The inbox endpoint is the draft one: /post/publish/video/init/ is Direct
      // Post and needs video.publish. It takes no post_info, so the creator
      // writes the caption and picks privacy in TikTok when finishing the draft.
      const init = await providerFetch(`${API}/post/publish/inbox/video/init/`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          source_info: { source: 'FILE_UPLOAD', video_size: videoSize, chunk_size: chunkSize, total_chunk_count: totalChunkCount },
        }),
        classify: this.classify,
      }).then((r) => r.json() as Promise<Record<string, any>>);

      const publishId = init?.data?.publish_id;
      const uploadUrl = init?.data?.upload_url;
      if (!publishId || !uploadUrl) {
        throw new BadBodyError(init?.error?.message || 'TikTok did not return an upload session');
      }

      // Bytes may or may not land (network cut mid-PUT): treat any throw here
      // as ambiguous and still return pending — the status poll decides.
      try {
        await this.putChunks(uploadUrl, ctx.post.media[0].url, videoSize);
      } catch (err) {
        console.warn(`[social/tiktok] chunk upload error for ${publishId}: ${(err as Error).message}`);
      }

      return { pendingData: { publishId } };
    }

    // Photos: PULL_FROM_URL only — no byte streaming path for photos.
    const photoImages: string[] = [];
    for (const m of ctx.post.media) photoImages.push(await verifiedPhotoUrl(m.url));
    // MEDIA_UPLOAD mode sends photo sets to the creator's inbox as drafts (Direct
    // Post stays off — see scopes above).
    const init = await providerFetch(`${API}/post/publish/content/init/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        post_mode: 'MEDIA_UPLOAD',
        media_type: 'PHOTO',
        post_info: {
          title: str(ctx.post.settings.title) || ctx.post.message.slice(0, 90),
          description: ctx.post.message.slice(0, 2000),
        },
        source_info: {
          source: 'PULL_FROM_URL',
          photo_cover_index: 0,
          photo_images: photoImages,
        },
      }),
      classify: this.classify,
    }).then((r) => r.json() as Promise<Record<string, any>>);

    const publishId = init?.data?.publish_id;
    if (!publishId) throw new BadBodyError(init?.error?.message || 'TikTok did not accept the photo post');
    return { pendingData: { publishId } };
  }

  /** Stream each chunk straight from the media store into the upload PUT —
   *  one range in flight at a time, never the whole file in memory. Chunk
   *  rejections are surfaced as BadBody (post will not publish); network
   *  errors propagate as ambiguous (caller keeps the publish pending). */
  private async putChunks(uploadUrl: string, mediaUrl: string, videoSize: number): Promise<void> {
    const { chunkSize, totalChunkCount } = this.chunkPlan(videoSize);
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = i === totalChunkCount - 1 ? videoSize - 1 : start + chunkSize - 1;
      const range = await fetchMediaRange(mediaUrl, start, end);

      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${videoSize}`,
        },
        body: range.body,
      });

      try {
        await range.body?.cancel();
      } catch {
        /* stream already consumed/closed */
      }

      if (put.status !== 200 && put.status !== 201 && put.status !== 206) {
        const text = await put.text().catch(() => '{}');
        const kind = this.classify(text, put.status);
        if (kind === 'refresh-token') throw new RefreshTokenError();
        if (kind === 'reconnect') throw new ReconnectError('Please reconnect this TikTok account');
        throw new BadBodyError(extractMessage(text) || 'TikTok rejected a video chunk');
      }
    }
  }

  async checkPostStatus(ctx: ProviderPostContext): Promise<PendingCheck> {
    const publishId = str(ctx.pendingData?.publishId);
    const status = await providerFetch(`${API}/post/publish/status/fetch/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ publish_id: publishId }),
      classify: this.classify,
    })
      .then(async (r) => {
        const text = await r.text();
        return { ...JSON.parse(text), publicId: publicPostId(text) } as Record<string, any>;
      })
      .catch((err) => {
        // Transient poll errors must NOT fail the post — it may already be
        // live; keep pending so the engine checks again next tick.
        if (err instanceof BadBodyError) return { data: { status: 'TRANSIENT', message: (err as Error).message } } as Record<string, any>;
        throw err;
      });

    switch (status?.data?.status) {
      case 'PUBLISH_COMPLETE': {
        const publicId = status.publicId;
        // profile is a display name (may hold spaces), not the @handle.
        const profile = encodeURIComponent(ctx.integration.profile || ctx.integration.internalId);
        return {
          status: 'completed',
          postId: publicId ? String(publicId) : publishId,
          releaseUrl: publicId ? `https://www.tiktok.com/@${profile}/video/${publicId}` : `https://www.tiktok.com/@${profile}`,
        };
      }
      case 'SEND_TO_USER_INBOX':
        // Drafts mode: uploads land in the creator's TikTok inbox for review
        // — this is the expected terminal state, surfaced as completed.
        return { status: 'completed', postId: publishId, releaseUrl: 'https://www.tiktok.com/messages' };
      case 'FAILED':
        throw new BadBodyError(status?.data?.message || 'TikTok refused to publish the post');
      default:
        return { status: 'pending', pendingData: { publishId } };
    }
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
