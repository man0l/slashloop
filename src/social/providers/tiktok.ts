// TikTok Content Posting API client — rewritten from the official docs
// (open.tiktokapis.com), using Postiz's tiktok.provider.ts as a behavioral
// cross-check only (AGPL — no code copied).
//
// Flow (video): /inbox/video/init/ (draft upload, video.upload scope)
// returns publish_id + upload_url; the video bytes are PUT to upload_url in chunks with Content-Range (5MB–64MB chunk rules);
// publishing completes asynchronously → poll /status/fetch/ until
// PUBLISH_COMPLETE. Flow (photos): PULL_FROM_URL only — the platform fetches
// the public image URLs itself, so photo media must be publicly reachable.

import { BadBodyError, PostGoneError, ReconnectError, RefreshTokenError } from '../errors.js';
import { assertPublicHttpUrl, extractMessage, fetchMediaRange, fetchMediaSize, providerFetch } from '../fetch.js';
import { num } from '../metrics-util.js';
import type {
  AccountProfile,
  AuthTokenDetails,
  MetricsContext,
  PendingCheck,
  PostDetails,
  PostMetrics,
  PostResponse,
  ProviderId,
  ProviderPostContext,
  RecentPost,
  RecentPostsContext,
  SocialConfig,
  SocialProvider,
} from '../types.js';

const API = 'https://open.tiktokapis.com/v2';
/** Where a finished draft upload points: the creator's TikTok inbox. */
export const TIKTOK_DRAFT_URL = 'https://www.tiktok.com/messages';
/** /video/list/ page size (TikTok's maximum) and pages read per listing. */
const LIST_PAGE = 20;
const LIST_PAGES = 2;

export class TikTokProvider implements SocialProvider {
  identifier: ProviderId = 'tiktok';
  name = 'TikTok';
  // Drafts-only: uploads land in the creator's TikTok inbox for review —
  // Direct Post is deliberately off (no video.publish scope requested).
  // video.list reads the account's public videos and their counters
  // (recentPosts, fetchMetrics). An account connected before it was requested
  // keeps publishing; its stats start once it is reconnected.
  scopes = ['user.info.basic', 'video.upload', 'video.list'];
  /** A draft row carries this release_url (and the upload's publish id) until
   *  discovery.ts finds the video the creator posted from it. */
  draftReleaseUrl = TIKTOK_DRAFT_URL;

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
    const params = new URLSearchParams({
      client_key: key,
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      scope: this.scopes.join(','),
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
    return this.withUserInfo(token);
  }

  async refreshToken(cfg: SocialConfig, refreshToken: string): Promise<AuthTokenDetails> {
    const token = await this.tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken });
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

  private async videos(path: string, token: string, fields: string, body: Record<string, unknown>): Promise<Record<string, any>> {
    const res = await providerFetch(`${API}${path}?fields=${fields}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body),
      classify: this.classify,
    }).catch((err) => {
      if (err instanceof BadBodyError && /scope_not_authorized|scope_permission_missed/.test(err.detail ?? '')) {
        throw new BadBodyError('TikTok stats need the video.list permission — reconnect this account to grant it', err.detail);
      }
      throw err;
    });
    return ((await res.json()) as Record<string, any>)?.data ?? {};
  }

  /** The account's latest public videos (video.list scope), newest first. */
  async recentPosts(ctx: RecentPostsContext): Promise<RecentPost[]> {
    const posts: RecentPost[] = [];
    let cursor: unknown;
    for (let page = 0; page < LIST_PAGES; page++) {
      const data = await this.videos('/video/list/', ctx.token, 'id,title,video_description,create_time,share_url', {
        max_count: LIST_PAGE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const v of (data.videos ?? []) as Array<Record<string, any>>) {
        const at = num(v?.create_time);
        if (!v?.id || at === undefined) continue;
        const id = String(v.id);
        posts.push({ id, permalink: v.share_url || `https://www.tiktok.com/@/video/${id}`, publishedAt: at, text: v.video_description || v.title || '' });
      }
      if (!data.has_more || data.cursor === undefined) break;
      cursor = data.cursor;
    }
    return posts;
  }

  /** Lifetime counters of one video (video.list scope). */
  async fetchMetrics(ctx: MetricsContext): Promise<PostMetrics> {
    // Still a draft in the creator's inbox (release_id is the upload's publish
    // id): there is no video to count until discovery.ts links the posted one.
    if (!/^\d+$/.test(ctx.releaseId)) return {};
    const data = await this.videos('/video/query/', ctx.token, 'id,view_count,like_count,comment_count,share_count', {
      filters: { video_ids: [ctx.releaseId] },
    });
    const video = ((data.videos ?? []) as Array<Record<string, any>>).find((v) => String(v?.id) === ctx.releaseId);
    // The owner's token is answered for every video of the account, so none = deleted.
    if (!video) throw new PostGoneError('TikTok returned no video for this id (deleted?)');
    return { views: num(video.view_count), likes: num(video.like_count), comments: num(video.comment_count), shares: num(video.share_count) };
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
          photo_images: ctx.post.media.map((m) => assertPublicHttpUrl(m.url, 'photo')),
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
      .then((r) => r.json() as Promise<Record<string, any>>)
      .catch((err) => {
        // Transient poll errors must NOT fail the post — it may already be
        // live; keep pending so the engine checks again next tick.
        if (err instanceof BadBodyError) return { data: { status: 'TRANSIENT', message: (err as Error).message } } as Record<string, any>;
        throw err;
      });

    switch (status?.data?.status) {
      case 'PUBLISH_COMPLETE': {
        const publicId = status?.data?.publicaly_available_post_id?.[0];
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
        return { status: 'completed', postId: publishId, releaseUrl: TIKTOK_DRAFT_URL };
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
