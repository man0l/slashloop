// YouTube Data API v3 client — rewritten from the official docs
// (developers.google.com/youtube), Postiz's youtube.provider.ts used as a
// behavioral cross-check only (AGPL — no code copied).
//
// Flow: start a resumable upload session (nothing exists on the channel
// until the last byte) → persist the session URI in pending_data → the
// engine's finalizePost streams the bytes in 5MB chunks (256KB-aligned),
// probing the session first so a retry resumes at the exact offset the
// session reports — a repeated finalize can therefore never duplicate a
// video. Access tokens last ~1h, so the engine refreshes before posting
// when token_expires_at is near.

import { BadBodyError, isTransientError, PostGoneError } from '../errors.js';
import { assertPublicHttpUrl, fetchMediaRange, fetchMediaSize, providerFetch } from '../fetch.js';
import { num as count } from '../metrics-util.js';
import type { AccountProfile, AuthTokenDetails, MetricsContext, PendingCheck, PostDetails, PostMetrics, PostResponse, PostRetention, ProviderId, ProviderPostContext, RecentPost, RecentPostsContext, SocialConfig, SocialProvider, ThumbnailContext } from '../types.js';

const OAUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const API = 'https://www.googleapis.com/youtube/v3';
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';
const UPLOAD_THUMBNAIL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';

const TITLE_MAX = 100;

/** Reel Factory captions put the hook on line 1; hashtags/credits follow. */
export function youtubeTitleFromCaption(message: string): string {
  const firstLine = message.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return firstLine.slice(0, TITLE_MAX);
}

const LANGUAGE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** settings.localizations → the Data API `localizations` object: translated
 *  titles and descriptions keyed by BCP-47 tag (es, pt-PT, vi…). Entries with a
 *  bad tag or no title are dropped; undefined when nothing usable is left. */
export function youtubeLocalizations(value: unknown): Record<string, { title: string; description: string }> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, { title: string; description: string }> = {};
  for (const [lang, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!LANGUAGE_TAG.test(lang) || !entry || typeof entry !== 'object') continue;
    const title = str((entry as Record<string, unknown>).title).trim().slice(0, TITLE_MAX);
    if (!title) continue;
    out[lang] = { title, description: str((entry as Record<string, unknown>).description).slice(0, 5000) };
  }
  return Object.keys(out).length ? out : undefined;
}

export class YouTubeProvider implements SocialProvider {
  identifier: ProviderId = 'youtube';
  name = 'YouTube';
  scopes = [
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/youtube.readonly',
    // Retention (engagedViews, averageViewPercentage, audienceWatchRatio) — SLA-1403.
    'https://www.googleapis.com/auth/yt-analytics.readonly',
  ];

  /** 5MB = 20 × 256KB — Google requires chunk sizes aligned to 256KB. */
  static readonly CHUNK_SIZE = 5 * 1024 * 1024;
  /** One finalize call uploads at most this long before handing back to the
   *  engine (pendingData.uploadedBytes makes the resume exact). Keeps a big
   *  video from monopolizing the shared cron tick. */
  static readonly UPLOAD_BATCH_MS = 60_000;
  static readonly MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

  classify = (body: string, status: number): 'refresh-token' | 'reconnect' | 'bad-body' | 'retry' | undefined => {
    if (status === 401 || body.includes('invalid_grant') || body.includes('invalid_credentials')) return 'refresh-token';
    if (body.includes('uploadLimitExceeded')) return 'bad-body';
    if (status === 429 || status >= 500) return 'retry';
    return undefined;
  };

  async generateAuthUrl(cfg: SocialConfig, redirectUri: string, state: string): Promise<string> {
    if (!cfg.youtube?.clientId) throw new BadBodyError('YouTube app is not configured');
    const params = new URLSearchParams({
      client_id: cfg.youtube.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: this.scopes.join(' '),
      state,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    });
    return `${OAUTH}?${params.toString()}`;
  }

  async authenticate(cfg: SocialConfig, code: string, redirectUri: string): Promise<AuthTokenDetails> {
    const token = await this.tokenRequest(cfg, { code, grant_type: 'authorization_code', redirect_uri: redirectUri });
    return this.withChannelInfo(token);
  }

  async refreshToken(cfg: SocialConfig, refreshToken: string): Promise<AuthTokenDetails> {
    const token = await this.tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken });
    return this.withChannelInfo(token, refreshToken);
  }

  private async tokenRequest(cfg: SocialConfig, body: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; expires_in?: number }> {
    const clientId = cfg.youtube?.clientId;
    const clientSecret = cfg.youtube?.clientSecret;
    if (!clientId || !clientSecret) throw new BadBodyError('YouTube app is not configured');

    const response = await providerFetch(TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...body }).toString(),
      classify: this.classify,
    });
    const parsed = (await response.json()) as Record<string, any>;
    if (!parsed?.access_token) throw new BadBodyError(parsed?.error_description || parsed?.error || 'Google token exchange failed');
    return parsed as { access_token: string; refresh_token?: string; expires_in?: number };
  }

  async fetchProfile(_cfg: SocialConfig, token: string): Promise<AccountProfile> {
    return this.withChannelInfo({ access_token: token });
  }

  private async withChannelInfo(token: { access_token: string; refresh_token?: string; expires_in?: number }, existingRefresh?: string): Promise<AuthTokenDetails> {
    const channel = await providerFetch(`${API}/channels?part=snippet&mine=true`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
      classify: this.classify,
    })
      .then((r) => r.json() as Promise<Record<string, any>>)
      .catch((err) => {
        if (isTransientError(err)) throw err;
        return {} as Record<string, any>;
      });

    const item = channel?.items?.[0];
    const snippet = item?.snippet ?? {};
    const internalId = String(item?.id ?? '');
    if (!internalId) throw new BadBodyError('No YouTube channel found for this Google account');

    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? existingRefresh,
      expiresIn: token.expires_in ?? 3600,
      internalId,
      name: snippet.title ?? 'YouTube channel',
      // customUrl arrives with a leading @ (the site renders its own @) —
      // normalize at storage so every consumer stays single-@.
      profile: String(snippet.customUrl ?? internalId).replace(/^@/, ''),
      picture: snippet.thumbnails?.default?.url,
    };
  }

  checkValidity(post: PostDetails): string | true {
    if (post.media.length !== 1 || !post.media[0].url.toLowerCase().includes('.mp4')) {
      return 'YouTube posts take exactly one video';
    }
    return true;
  }

  async postPending(ctx: ProviderPostContext): Promise<PostResponse> {
    const media = ctx.post.media[0];
    const videoSize = await fetchMediaSize(media.url);

    const title = str(ctx.post.settings.title) || youtubeTitleFromCaption(ctx.post.message);
    const localizations = youtubeLocalizations(ctx.post.settings.localizations);
    // Localizations only count with a default language; English unless the post says otherwise.
    const defaultLanguage = str(ctx.post.settings.defaultLanguage) || (localizations ? 'en' : '');
    const defaultAudioLanguage = str(ctx.post.settings.defaultAudioLanguage) || defaultLanguage;
    if (localizations && defaultLanguage) delete localizations[defaultLanguage];
    const withLocalizations = !!localizations && Object.keys(localizations).length > 0;
    const parts = withLocalizations ? 'snippet,status,localizations' : 'snippet,status';
    const session = await providerFetch(`${UPLOAD}?uploadType=resumable&part=${parts}&notifySubscribers=true`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'video/mp4',
        'X-Upload-Content-Length': String(videoSize),
      },
      body: JSON.stringify({
        snippet: {
          title,
          description: ctx.post.message.slice(0, 5000),
          ...(Array.isArray(ctx.post.settings.tags) && ctx.post.settings.tags.length ? { tags: (ctx.post.settings.tags as string[]).slice(0, 15) } : {}),
          ...(defaultLanguage ? { defaultLanguage, defaultAudioLanguage } : {}),
        },
        status: {
          privacyStatus: str(ctx.post.settings.privacy) || 'public',
          selfDeclaredMadeForKids: Boolean(ctx.post.settings.madeForKids),
        },
        ...(withLocalizations ? { localizations } : {}),
      }),
      classify: this.classify,
    });

    const uploadUri = session.headers.get('location');
    if (!uploadUri) throw new BadBodyError('Could not start the YouTube upload session');

    return { pendingData: { uploadUri, videoSize, uploadedBytes: 0, thumbnail: media.thumbnail ?? '', videoId: null } };
  }

  /** The channel's latest 50 uploads (youtube.readonly; channels + playlistItems,
   *  1 quota unit each — search.list would be 100) — videos the user uploaded
   *  by hand, found by link, else by title or description. */
  async recentPosts(ctx: RecentPostsContext): Promise<RecentPost[]> {
    const get = (path: string) =>
      providerFetch(`${API}${path}`, { headers: { Authorization: `Bearer ${ctx.token}` }, classify: this.classify }).then((r) => r.json() as Promise<Record<string, any>>);
    const channel = await get('/channels?part=contentDetails&mine=true');
    const uploads = channel?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) throw new BadBodyError('YouTube returned no uploads playlist for this channel');
    const res = await get(`/playlistItems?part=snippet,contentDetails&maxResults=50&playlistId=${encodeURIComponent(uploads)}`);
    return ((res?.items ?? []) as Array<Record<string, any>>).flatMap((item) => {
      const id = item?.contentDetails?.videoId;
      const at = Date.parse(item?.contentDetails?.videoPublishedAt ?? item?.snippet?.publishedAt ?? '');
      if (!id || !Number.isFinite(at)) return [];
      return [{ id: String(id), permalink: `https://www.youtube.com/watch?v=${id}`, publishedAt: Math.floor(at / 1000), text: item.snippet?.description ?? '', title: item.snippet?.title ?? '' }];
    });
  }

  /** videos.list statistics — covered by the youtube.readonly scope. */
  async fetchMetrics(ctx: MetricsContext): Promise<PostMetrics> {
    const res = (await providerFetch(`${API}/videos?part=statistics&id=${encodeURIComponent(ctx.releaseId)}`, {
      headers: { Authorization: `Bearer ${ctx.token}` },
      classify: this.classify,
    }).then((r) => r.json())) as Record<string, any>;
    const stats = res?.items?.[0]?.statistics;
    // The owner's token still sees private/unlisted videos, so no item = deleted.
    if (!stats) throw new PostGoneError('YouTube returned no statistics for this video (deleted?)');
    // The Data API's favoriteCount is deprecated and always 0.
    const base: PostMetrics = { views: count(stats.viewCount), likes: count(stats.likeCount), comments: count(stats.commentCount) };
    // Retention needs yt-analytics.readonly; a channel connected before that
    // scope existed answers 403 until reconnected — keep the Data API counters.
    try {
      const retention = await this.fetchRetention(ctx, base.views);
      return { ...base, ...(retention ? { retention } : {}), insightsStatus: 'ok' };
    } catch (err) {
      const msg = String((err as Error).message ?? '');
      const denied = /\b(403|401)\b|insufficient|forbidden/i.test(msg);
      return { ...base, insightsStatus: denied ? 'missing_permission' : 'analytics_error' };
    }
  }

  /** youtubeAnalytics.reports.query for one video: lifetime totals + the
   *  audience-retention curve. engagedViews is Studio's "stayed to watch"
   *  numerator (views that did not swipe away). */
  private async fetchRetention(ctx: MetricsContext, dataApiViews: number | undefined): Promise<PostRetention | undefined> {
    const startDate = ctx.publishedAt ? new Date(ctx.publishedAt * 1000).toISOString().slice(0, 10) : '2005-02-14';
    const query = (params: Record<string, string>) =>
      providerFetch(`${ANALYTICS}?${new URLSearchParams({ ids: 'channel==MINE', filters: `video==${ctx.releaseId}`, startDate, endDate: new Date().toISOString().slice(0, 10), ...params })}`, {
        headers: { Authorization: `Bearer ${ctx.token}` },
        classify: this.classify,
      }).then((r) => r.json() as Promise<Record<string, any>>);

    const totals = await query({ metrics: 'views,engagedViews,averageViewPercentage,averageViewDuration' });
    const row = totals?.rows?.[0];
    if (!Array.isArray(row)) return undefined; // too fresh — Analytics lags the Data API by a day or so
    const cols: string[] = (totals.columnHeaders ?? []).map((h: { name: string }) => h.name);
    const at = (name: string) => count(row[cols.indexOf(name)]);
    const views = at('views') ?? dataApiViews;
    const engaged = at('engagedViews');

    let curve: number[] | null = null;
    try {
      const c = await query({ dimensions: 'elapsedVideoTimeRatio', metrics: 'audienceWatchRatio', sort: 'elapsedVideoTimeRatio' });
      const vals = (c?.rows as unknown[][] | undefined)?.map((r) => count(r[1]));
      if (vals?.length && vals.every((v): v is number => v !== undefined)) curve = vals.map((v) => Math.round(v * 1000) / 1000);
    } catch {
      /* the curve is a bonus; totals are what matter */
    }

    return {
      engagedViews: engaged ?? null,
      avgViewPercentage: at('averageViewPercentage') ?? null,
      avgViewDurationSecs: at('averageViewDuration') ?? null,
      stayedToWatch: engaged !== undefined && views ? Math.min(1, engaged / views) : null,
      curve,
    };
  }

  async checkPostStatus(ctx: ProviderPostContext): Promise<PendingCheck> {
    const uploadUri = str(ctx.pendingData?.uploadUri);
    const videoSize = num(ctx.pendingData?.videoSize);

    // Probe the session: 200 → video exists (upload done), 308 → still
    // missing bytes (Range header says how many landed). A transient probe
    // failure must not fail the post — it may already be complete; keep
    // pending so the engine checks again next tick.
    let probe: { videoId: string } | { uploadedBytes: number };
    try {
      probe = await this.probeSession(ctx.token, uploadUri, videoSize);
    } catch (err) {
      // Only an expired session is a definite failure; every other probe
      // error (5xx, lost contact) is transient — the video may already be
      // complete, so keep pending and let the engine check again next tick.
      if (err instanceof BadBodyError && String(err.message).includes('expired')) throw err;
      if (err instanceof BadBodyError) return { status: 'pending', pendingData: { ...ctx.pendingData } };
      throw err;
    }

    if ('videoId' in probe) {
      if (ctx.pendingData?.thumbnail) {
        return { status: 'ready', pendingData: { ...ctx.pendingData, videoId: probe.videoId } };
      }
      return { status: 'completed', postId: probe.videoId, releaseUrl: `https://www.youtube.com/watch?v=${probe.videoId}` };
    }

    if (probe.uploadedBytes >= videoSize) {
      // All bytes accepted but no video resource yet — treat as still
      // processing; the next probe will return the video.
      return { status: 'pending', pendingData: { ...ctx.pendingData, uploadedBytes: probe.uploadedBytes } };
    }

    return { status: 'ready', pendingData: { ...ctx.pendingData, uploadedBytes: probe.uploadedBytes } };
  }

  async finalizePost(ctx: ProviderPostContext): Promise<PendingCheck> {
    const uploadUri = str(ctx.pendingData?.uploadUri);
    const videoSize = num(ctx.pendingData?.videoSize);
    const media = ctx.post.media[0];

    // Ask the session for the truth before sending anything — a previous run
    // may have died mid-chunk, or completed without reporting.
    const probe = await this.probeSession(ctx.token, uploadUri, videoSize);
    let uploaded = 'videoId' in probe ? videoSize : probe.uploadedBytes;
    const started = Date.now();

    while (uploaded < videoSize) {
      if (Date.now() - started > YouTubeProvider.UPLOAD_BATCH_MS) {
        return { status: 'pending', pendingData: { ...ctx.pendingData, uploadedBytes: uploaded } };
      }

      const end = Math.min(uploaded + YouTubeProvider.CHUNK_SIZE, videoSize) - 1;
      const range = await fetchMediaRange(media.url, uploaded, end);
      const put = await fetch(uploadUri, {
        method: 'PUT',
        headers: {
          'Content-Range': `bytes ${uploaded}-${end}/${videoSize}`,
          'Content-Type': 'video/mp4',
          'Content-Length': String(end - uploaded + 1),
        },
        body: range.body,
      });
      try {
        await range.body?.cancel();
      } catch {
        /* stream already consumed */
      }

      if (put.status === 200 || put.status === 201) {
        const body = (await put.json().catch(() => ({}))) as Record<string, any>;
        const videoId = String(body?.id ?? '');
        uploaded = videoSize;

        if (ctx.pendingData?.thumbnail) {
          await this.setThumbnail({ token: ctx.token, releaseId: videoId, thumbnailUrl: String(ctx.pendingData.thumbnail) }).catch((err) => {
            // The video is live either way; set_social_post_thumbnail can retry.
            console.warn(`[social] youtube thumbnail for ${videoId} not set: ${(err as Error).message}`);
          });
        }
        return { status: 'completed', postId: videoId, releaseUrl: `https://www.youtube.com/watch?v=${videoId}` };
      }

      if (put.status === 308) {
        const rangeHeader = put.headers.get('range');
        uploaded = rangeHeader ? Number(rangeHeader.split('-')[1]) + 1 : end + 1;
        continue;
      }

      const text = await put.text().catch(() => '{}');
      if (this.classify(text, put.status) === 'retry') {
        // Session stays resumable — hand back to the engine and resume later.
        return { status: 'pending', pendingData: { ...ctx.pendingData, uploadedBytes: uploaded } };
      }
      throw new BadBodyError(`YouTube upload failed (${put.status})`);
    }

    // Everything already landed on a previous run: probe again for the id.
    const finalProbe = await this.probeSession(ctx.token, uploadUri, videoSize);
    if ('videoId' in finalProbe) {
      return { status: 'completed', postId: finalProbe.videoId, releaseUrl: `https://www.youtube.com/watch?v=${finalProbe.videoId}` };
    }
    return { status: 'pending', pendingData: { ...ctx.pendingData, uploadedBytes: finalProbe.uploadedBytes } };
  }

  // PUT with a `Content-Range: bytes STAR/N` header and no body — the
  // session reports either the finished video (200 + id) or the received
  // byte count (308 + Range). 404/410 = session expired → definite failure,
  // not retryable.
  private async probeSession(token: string, uploadUri: string, videoSize: number): Promise<{ videoId: string } | { uploadedBytes: number }> {
    const probe = await fetch(uploadUri, {
      method: 'PUT',
      headers: { 'Content-Range': `bytes */${videoSize}`, 'Content-Length': '0' },
    }).catch(() => {
      throw new BadBodyError('Lost contact with the YouTube upload session');
    });

    if (probe.status === 200 || probe.status === 201) {
      const body = (await probe.json().catch(() => ({}))) as Record<string, any>;
      const videoId = String(body?.id ?? '');
      if (!videoId) throw new BadBodyError('YouTube session completed without a video id');
      return { videoId };
    }

    if (probe.status === 308) {
      const rangeHeader = probe.headers.get('range');
      return { uploadedBytes: rangeHeader ? Number(rangeHeader.split('-')[1]) + 1 : 0 };
    }

    if (probe.status === 404 || probe.status === 410) {
      throw new BadBodyError('The upload session expired before the video was uploaded');
    }

    throw new BadBodyError(`YouTube upload status check failed (${probe.status})`);
  }

  /** thumbnails.set — works on any video the channel owns, published or not.
   *  Custom thumbnails need a verified channel and a JPEG/PNG up to 2MB. */
  async setThumbnail(ctx: ThumbnailContext): Promise<void> {
    assertPublicHttpUrl(ctx.thumbnailUrl, 'thumbnail');
    const thumb = await fetch(ctx.thumbnailUrl);
    if (!thumb.ok) throw new BadBodyError(`Could not download the thumbnail image (${thumb.status})`);
    const bytes = await thumb.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > YouTubeProvider.MAX_THUMBNAIL_BYTES) {
      throw new BadBodyError('YouTube thumbnails must be a JPEG or PNG under 2MB');
    }
    const declared = (thumb.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    try {
      await providerFetch(`${UPLOAD_THUMBNAIL}?videoId=${encodeURIComponent(ctx.releaseId)}&uploadType=media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': declared === 'image/png' ? 'image/png' : 'image/jpeg' },
        body: bytes,
        classify: this.classify,
      });
    } catch (err) {
      if (err instanceof BadBodyError && /permission|forbidden/i.test(`${err.message} ${err.detail ?? ''}`)) {
        throw new BadBodyError('YouTube refused the custom thumbnail: the channel must be verified (youtube.com/verify) before custom thumbnails are allowed.', err.detail ?? err.message);
      }
      throw err;
    }
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
