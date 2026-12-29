// ---------------------------------------------------------------------------
// MCP App — the outlier gallery. docs/media-storage-plan.md §4.
//
// A `ui://` resource rendered inside the conversation (MCP Apps, SEP-1865).
// Phase 1 is what made this worth building: the cards read stored thumbnails
// rather than source-CDN URLs that expire within hours, and the key moments
// come from schema v3.
//
// Deliberately self-contained — inline CSS, inline JS, no external scripts.
// The host renders this in a sandboxed iframe under a deny-by-default CSP, so
// every origin has to be declared; the declared origins (resourceDomains in
// src/tools/gallery.ts) only back the direct-URL fallback rendering.
//
// Media delivery follows the ext-apps video-resource-server pattern. Inside
// an MCP host the page runs a minimal ui/initialize + resources/read
// handshake (mirroring the SDK's PostMessageTransport — ~80 lines instead of
// the 300KB client bundle) and loads each cover and each MP4 as a base64
// blob over the host channel, turning them into object URLs. That removes
// the CSP dependence entirely: covers and playback work even in hosts that
// ignore `_meta.ui.csp.resourceDomains`. Outside a host (the signed /gallery
// browser route) window.parent === window, the handshake is skipped and the
// direct thumb/media URLs render exactly as before.
//
// Filters (outlier threshold, min views, sort) and Prev/Next pagination run
// entirely client-side over the cards already inlined into the HTML — no
// fetch, so they work inside Claude's sandbox without connect-src. Load a
// larger pool server-side so filtering + paging still has material to show.
// ---------------------------------------------------------------------------

import { EDIT_CHARACTER_DIRECTION_PREFIX, EDIT_MAX_CREDITS } from '../experiments/schema.js';

export interface GalleryCard {
  id: string;
  /** 1-based position in the pool this card was built from — stable across
   *  client-side re-sort/re-page, and what a caller means by "video 3". */
  index: number;
  creatorHandle: string;
  caption: string;
  url: string;
  thumbUrl: string | null;
  views: number;
  engagementRate: string;
  outlierScore: number | null;
  durationSec: number | null;
  /** Epoch ms the video was posted — drives the "newest" sort. */
  postedAt: number;
  /** Friendly key of the backend behind the most recent analysis, or null when
   *  the video has never been analysed — feeds the "Analyzed by" toolbar. */
  analyzedBy: 'openrouter' | null;
  /** Epoch ms the most recent analysis was created — drives "recently analyzed"
   *  ordering when an "Analyzed by" backend is selected. */
  analyzedAt: number | null;
  /** Signed URL for the stored MP4, null when nothing is stored (or it expired). */
  mediaUrl: string | null;
  /**
   * `covers://slashloop/{id}` — the stored TikTok cover as a base64-blob
   * resource read, null when no cover is stored. Lets the app embed covers
   * over the MCP channel instead of relying on img-src CSP.
   */
  coverUri: string | null;
  /**
   * `videos://slashloop/{id}` — the stored MP4 as a base64-blob resource read,
   * null when nothing is stored. Has the same underlying condition as
   * mediaUrl, plus the case where the object is stored but signing failed.
   */
  videoUri: string | null;
  /** Photo-carousel URLs when the TikTok is a slideshow (no MP4). */
  slideshowImages: string[];
  /** AI-recreated carousel URLs. */
  recreationImages: string[];
  /** True when this TikTok is a photo post — never offer MP4 download. */
  isSlideshow: boolean;
  /**
   * True when this card can be selected for an experiment: a native photo
   * carousel OR a video with a Recreate deck (video → slideshow). Mirrors the
   * server gate in src/experiments/service.ts (`isPhotoPost ||
   * * hasExperimentSlides`) — a video whose recreation finished must stay
   * selectable even though it is not a photo post.
   */
  experimentEligible: boolean;
  /** Why this video couldn't be scraped by the fetch worker (scraper provider), when
   *  it has no stored video — lets the card show an error icon + tooltip. */
  fetchError: { code: string; message: string } | null;
  /** True when this post is from the workspace's own TikTok (Source.isSelf
   *  or the same handle). Gallery shows a You badge. */
  isSelf: boolean;
  keyMoments: Array<{
    timestampSec: number;
    role: string;
    subjectAction: string;
    framing: string | null;
    lighting: string | null;
  }>;
}

/** Initial filter state baked into the HTML (tool args or resource query). */
export interface GalleryFilters {
  /** Minimum outlier score, 0 = any. */
  minOutlier?: number;
  /** Minimum views, 0 = any. */
  minViews?: number;
  /** Sort key for the visible set. */
  sortBy?: 'outlier_score' | 'views' | 'newest';
  /**
   * Initial "Analyzed by" backend for the toolbar ('' = any). Choosing a
   * backend shows only videos whose most recent analysis ran there, ordered
   * most-recently-analyzed first.
   */
  analyzedBy?: 'openrouter';
  /**
   * Thumbnail density in the Claude iframe:
   * large / medium / small grids, or list (smallest thumbs, one row each).
   */
  density?: 'large' | 'medium' | 'small' | 'list';
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function cardHtml(c: GalleryCard): string {
  const moments = c.keyMoments.length
    ? `<div class="moments">${c.keyMoments.map(m => `
        <button class="moment" data-video="${esc(c.id)}" data-t="${m.timestampSec}"
                title="${esc(m.subjectAction)}">
          <span class="role">${esc(m.role)}</span>
          <span class="t">${m.timestampSec.toFixed(1)}s</span>
        </button>`).join('')}</div>`
    : '';

  // The <video> is wrapped so host mode can lay a play overlay over it
  // without geometry guessing. preload="none" so a gallery of them costs
  // nothing until someone actually asks for one — egress is metered on this
  // plan. The player is stacked over the cover (see .media) rather than
  // below it: no poster, so the stored thumbnail underneath is the player's
  // face and each card shows the 9:16 frame once instead of twice.
  const fetchMsg = c.fetchError ? `${c.fetchError.message} (${c.fetchError.code})` : null;
  const player = c.mediaUrl
    ? `<div class="player-wrap"><video id="v-${esc(c.id)}" class="player" preload="none" controls playsinline
              src="${esc(c.mediaUrl)}"${c.videoUri ? ` data-video-uri="${esc(c.videoUri)}"` : ''}></video></div>`
    : null;
  const nomedia = c.mediaUrl
    ? ''
    : fetchMsg
      ? `<p class="nomedia nomedia-fetch">⛔ Could not scrape this video — ${esc(fetchMsg)}. Frames unavailable.</p>`
      : `<p class="nomedia">No stored video — expired or never analysed. Frames unavailable.</p>`;

  // Cover: direct stored URL for the no-host fallback, plus data-cover-uri so
  // host mode can swap in the blob read (the only source when the public
  // thumb origin is missing from the host's CSP).
  const coverAttrs = c.coverUri ? ` data-cover-uri="${esc(c.coverUri)}"` : '';
  const thumb = c.thumbUrl
    ? `<img class="thumb" src="${esc(c.thumbUrl)}" alt="" loading="lazy"${coverAttrs}/>`
    : `<div class="thumb placeholder"${coverAttrs}></div>`;

  const score = c.outlierScore ?? 0;
  // The experiment survey runs on recreated decks too: prefer them (they are
  // the clean, overlay-stripped slides the user generated) and fall back to
  // the original carousel count.
  const slideCount = c.experimentEligible
    ? Math.max(c.recreationImages.length, c.slideshowImages.length, 1)
    : 0;
  // data-* drives client-side filters (no network). data-video-id /
  // data-slide-count drive the experiment survey: experiment-eligible cards
  // (native carousels + Recreate decks) can be selected, and the slide count
  // sizes the edit-mode overlay form. data-is-slideshow now marks that same
  // eligibility (not just photo posts) for survey consumers.
  return `
  <article class="card"
           data-score="${score}"
           data-views="${c.views}"
           data-posted="${c.postedAt}"
           data-analyzed-by="${esc(c.analyzedBy ?? '')}"
           data-analyzed-at="${c.analyzedAt ?? ''}"
           data-has-media="${c.mediaUrl ? '1' : '0'}"
           data-fetch-error="${c.fetchError ? esc(c.fetchError.code) : ''}"
           data-handle="${esc(c.creatorHandle.toLowerCase())}"
           data-video-id="${esc(c.id)}"
           data-is-slideshow="${c.experimentEligible ? '1' : '0'}"
           data-slide-count="${slideCount}">
    <div class="index-tag">
      <span class="index-badge" title="Reference this as &quot;video ${c.index}&quot;">${c.index}</span>
      <button type="button" class="copy-id" data-copy-id="${esc(c.id)}" title="Copy video ID ${esc(c.id)}" aria-label="Copy ID of video ${c.index}">Copy ID</button>
    </div>
    ${c.experimentEligible
      ? `<label class="select-wrap" title="Select for experiment"><input type="checkbox" class="select-box" data-select-video="${esc(c.id)}" aria-label="Select video ${c.index} for experiment"/></label>`
      : ''}
    <div class="media">${thumb}${player ?? ''}</div>
    <div class="body">
      <div class="meta">
        <strong>@${esc(c.creatorHandle)}</strong>
        ${c.isSelf ? '<span class="self-badge">You</span>' : ''}
        <span>${compact(c.views)} views</span>
        <span>${esc(c.engagementRate)} eng</span>
        ${c.outlierScore != null ? `<span class="score-badge">${c.outlierScore.toFixed(1)}x</span>` : ''}
        ${c.durationSec != null ? `<span>${c.durationSec}s</span>` : ''}
        ${c.fetchError ? `<span class="fetch-error" title="Could not be scraped — ${esc(fetchMsg)}" aria-label="scrape error">⛔</span>` : ''}
      </div>
      <p class="caption">${esc(c.caption) || '<em>no caption</em>'}</p>
      ${nomedia}
      ${moments}
      <a class="src" href="${esc(c.url)}" target="_blank" rel="noreferrer">open on TikTok</a>
    </div>
  </article>`;
}

function selectedAttr(current: number | string, value: number | string): string {
  return String(current) === String(value) ? ' selected' : '';
}

/** Default cards per page for the medium grid (client-side only). */
const PAGE_SIZE_MEDIUM = 12;

function toolbarHtml(filters: GalleryFilters): string {
  const minOutlier = filters.minOutlier ?? 0;
  const minViews = filters.minViews ?? 0;
  const sortBy = filters.sortBy ?? 'outlier_score';
  const analyzedBy = filters.analyzedBy ?? '';
  const density = filters.density ?? 'medium';

  return `
<header class="toolbar" role="region" aria-label="Gallery filters">
  <div class="filters">
    <label class="field">
      <span class="field-label">Outlier score</span>
      <select id="f-outlier" aria-label="Minimum outlier score">
        <option value="0"${selectedAttr(minOutlier, 0)}>Any</option>
        <option value="2"${selectedAttr(minOutlier, 2)}>≥ 2×</option>
        <option value="5"${selectedAttr(minOutlier, 5)}>≥ 5×</option>
        <option value="10"${selectedAttr(minOutlier, 10)}>≥ 10×</option>
        <option value="25"${selectedAttr(minOutlier, 25)}>≥ 25×</option>
        <option value="50"${selectedAttr(minOutlier, 50)}>≥ 50×</option>
        <option value="100"${selectedAttr(minOutlier, 100)}>≥ 100×</option>
      </select>
    </label>
    <label class="field">
      <span class="field-label">Min views</span>
      <select id="f-views" aria-label="Minimum views">
        <option value="0"${selectedAttr(minViews, 0)}>Any</option>
        <option value="10000"${selectedAttr(minViews, 10000)}>≥ 10K</option>
        <option value="100000"${selectedAttr(minViews, 100000)}>≥ 100K</option>
        <option value="1000000"${selectedAttr(minViews, 1000000)}>≥ 1M</option>
        <option value="10000000"${selectedAttr(minViews, 10000000)}>≥ 10M</option>
      </select>
    </label>
    <label class="field">
      <span class="field-label">Sort</span>
      <select id="f-sort" aria-label="Sort cards">
        <option value="outlier_score"${selectedAttr(sortBy, 'outlier_score')}>Outlier score</option>
        <option value="views"${selectedAttr(sortBy, 'views')}>Most views</option>
        <option value="newest"${selectedAttr(sortBy, 'newest')}>Newest</option>
      </select>
    </label>
    <label class="field">
      <span class="field-label">Analyzed by</span>
      <select id="f-analyzed" aria-label="Analysis backend">
        <option value=""${selectedAttr(analyzedBy, '')}>Any</option>
        <option value="openrouter"${selectedAttr(analyzedBy, 'openrouter')}>OpenRouter</option>
      </select>
    </label>
    <label class="field">
      <span class="field-label">Thumbnails</span>
      <select id="f-density" aria-label="Thumbnail size and layout">
        <option value="large"${selectedAttr(density, 'large')}>Large</option>
        <option value="medium"${selectedAttr(density, 'medium')}>Medium</option>
        <option value="small"${selectedAttr(density, 'small')}>Small</option>
        <option value="list"${selectedAttr(density, 'list')}>List (smallest)</option>
      </select>
    </label>
    <label class="field check">
      <input type="checkbox" id="f-media" />
      <span class="field-label">Has stored video</span>
    </label>
  </div>
  <div class="pager" role="navigation" aria-label="Gallery pages">
    <button type="button" class="page-btn" id="f-prev" aria-label="Previous page">← Prev</button>
    <p class="count" id="f-count" aria-live="polite"></p>
    <button type="button" class="page-btn" id="f-next" aria-label="Next page">Next →</button>
  </div>
</header>`;
}

export function renderGallery(
  cards: GalleryCard[],
  note?: string,
  filters: GalleryFilters = {},
): string {
  const body = cards.length
    ? cards.map(cardHtml).join('')
    : `<p class="empty" id="empty-pool">No videos yet. Track a source and run <code>refresh_source</code>.</p>`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>slashloop — outliers</title>
<style>
  :root { color-scheme: light dark; --line: color-mix(in srgb, currentColor 14%, transparent); }
  body { font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; margin: 0; padding: 12px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: flex-end;
             justify-content: space-between; margin-bottom: 12px;
             padding-bottom: 12px; border-bottom: 1px solid var(--line); }
  .filters { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: flex-end; }
  .field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
  .field.check { flex-direction: row; align-items: center; gap: 6px; padding-bottom: 2px; }
  .field-label { opacity: .75; font-weight: 500; }
  select { font: inherit; font-size: 13px; padding: 5px 8px; border: 1px solid var(--line);
           border-radius: 8px; background: transparent; color: inherit; min-width: 7.5rem;
           max-width: 100%; }
  select:focus, .field.check input:focus { outline: 2px solid color-mix(in srgb, currentColor 35%, transparent);
           outline-offset: 1px; }
  .pager { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .page-btn { font: inherit; font-size: 13px; padding: 5px 12px; border: 1px solid var(--line);
              border-radius: 8px; background: none; color: inherit; cursor: pointer; }
  .page-btn:hover:not(:disabled) { border-color: currentColor; }
  .page-btn:disabled { opacity: .35; cursor: not-allowed; }
  .page-btn:focus { outline: 2px solid color-mix(in srgb, currentColor 35%, transparent); outline-offset: 1px; }
  .count { margin: 0; font-size: 12px; opacity: .7; white-space: nowrap; min-width: 9rem; text-align: center; }

  /* ---- density: medium (default) ---- */
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }
  .card { position: relative; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
  .card[hidden] { display: none !important; }
  .index-tag { position: absolute; top: 6px; left: 6px; z-index: 3; display: flex; gap: 4px; align-items: center; }
  .index-badge { min-width: 18px; height: 18px;
    padding: 0 5px; border-radius: 999px; background: rgba(0,0,0,.65); color: #fff; font-size: 10px;
    font-weight: 700; display: flex; align-items: center; justify-content: center; line-height: 1; }
  .copy-id { font: inherit; height: 18px; padding: 0 7px; border: none; border-radius: 999px;
    background: rgba(0,0,0,.65); color: #fff; font-size: 10px; font-weight: 600; line-height: 1;
    cursor: pointer; white-space: nowrap; }
  .copy-id:hover { background: rgba(0,0,0,.85); }
  .copy-id:focus { outline: 2px solid #fff; outline-offset: 1px; }
  .density-list .index-tag { position: static; margin-left: 6px; align-self: center; flex-direction: column; }
  /* Stored covers are TikTok's native 9:16 frames (typically 720x1280); the
     box keeps that ratio so nothing is cropped or letterboxed. */
  .media { position: relative; }
  .thumb { width: 100%; aspect-ratio: 9/16; object-fit: cover; display: block; background: var(--line); }
  .thumb.placeholder { display: grid; place-items: center; }
  .body { padding: 10px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; opacity: .8; }
  .score-badge { font-weight: 600; opacity: 1; }
  .self-badge { font-weight: 700; opacity: 1; color: #0F7B6C; }
  .fetch-error { cursor: help; font-size: 13px; line-height: 1; color: #ff5c5c; }
  .nomedia-fetch { color: #ff5c5c; opacity: .85; }
  .caption { margin: 0; font-size: 13px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .player-wrap { position: absolute; inset: 0; z-index: 2; }
  /* An idle <video> paints an opaque box over the cover, so it stays
     invisible until it first plays; the play overlay is the affordance. */
  .player { width: 100%; height: 100%; display: block; object-fit: contain; background: #000; visibility: hidden; }
  .media.playing .player { visibility: visible; }
  /* Sits over the cover until the first play. In host mode that play waits
     on the blob resource read, so the glyph matters while src is stripped. */
  .play-overlay { position: absolute; inset: 0; display: grid; place-items: center;
                  cursor: pointer; background: rgba(0,0,0,.25); }
  .play-overlay .glyph { font-size: 34px; color: #fff; line-height: 1;
                         text-shadow: 0 1px 6px rgba(0,0,0,.6); pointer-events: none; }
  .nomedia { margin: 0; font-size: 12px; opacity: .6; }
  .moments { display: flex; flex-wrap: wrap; gap: 6px; }
  .moment { font: inherit; font-size: 11px; padding: 3px 7px; border: 1px solid var(--line);
            border-radius: 999px; background: none; color: inherit; cursor: pointer; display: flex; gap: 5px; }
  .moment:hover { border-color: currentColor; }
  .moment .t { opacity: .6; }
  .src { font-size: 12px; opacity: .7; }

  /* large thumbs — fewer columns, bigger cover */
  .density-large .grid { gap: 14px; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); }
  .density-large .body { padding: 12px; gap: 10px; }
  .density-large .caption { font-size: 14px; -webkit-line-clamp: 3; }

  /* small thumbs — denser grid */
  .density-small .grid { gap: 8px; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); }
  .density-small .body { padding: 6px; gap: 4px; }
  .density-small .meta { gap: 4px 6px; font-size: 11px; }
  .density-small .caption { font-size: 11px; -webkit-line-clamp: 1; }
  .density-small .nomedia,
  .density-small .moments,
  .density-small .player-wrap { display: none; }
  .density-small .src { font-size: 11px; }

  /* list — smallest thumbs, one row per video */
  .density-list .grid { display: flex; flex-direction: column; gap: 6px; }
  .density-list .card { flex-direction: row; align-items: stretch; border-radius: 8px; }
  .density-list .media { width: 48px; min-width: 48px; align-self: center; margin-left: 6px; }
  .density-list .thumb { aspect-ratio: 9/16; border-radius: 4px; }
  .density-list .body { padding: 6px 10px; gap: 2px; flex: 1; justify-content: center; }
  .density-list .meta { gap: 4px 8px; font-size: 12px; }
  .density-list .caption { font-size: 12px; -webkit-line-clamp: 1; }
  .density-list .nomedia,
  .density-list .moments,
  .density-list .player-wrap { display: none; }
  .density-list .src { font-size: 11px; }

  .empty, .note { opacity: .7; }
  .note { font-size: 12px; margin: 0 0 10px; }

  /* ---- experiment survey: selection + stepped wizard ---- */
  .select-wrap { position: absolute; top: 6px; right: 6px; z-index: 3; }
  .select-box { width: 20px; height: 22px; accent-color: #FF4D00; cursor: pointer; }
  .card.selected { outline: 2px solid #FF4D00; outline-offset: -2px; }
  .exp-bar { position: sticky; bottom: 12px; z-index: 5; display: none; margin: 12px auto 0;
             width: fit-content; max-width: 100%; gap: 10px; align-items: center;
             padding: 10px 14px; border-radius: 12px; border: 1px solid var(--line);
             background: color-mix(in srgb, canvas 92%, transparent);
             box-shadow: 0 4px 18px rgba(0,0,0,.18); font-size: 13px; }
  .exp-bar.show { display: flex; }
  .exp-bar button { font: inherit; font-size: 13px; font-weight: 600; padding: 7px 14px;
                    border: none; border-radius: 8px; background: #FF4D00; color: #fff; cursor: pointer; }
  .exp-bar button:disabled { opacity: .4; cursor: not-allowed; }
  .exp-bar .clear { background: none; color: inherit; border: 1px solid var(--line); }
  /* The host sizes the iframe to the content height (size-changed below), and
     a fixed modal adds none — reserve room so it is not clipped. */
  body:has(.modal-backdrop.show) { min-height: 760px; }
  .modal-backdrop { position: fixed; inset: 0; z-index: 50; display: none;
                    background: rgba(0,0,0,.5); padding: 20px; overflow-y: auto; }
  .modal-backdrop.show { display: block; }
  .modal { max-width: 560px; margin: 4vh auto; border-radius: 14px; padding: 20px;
           background: canvas; color: canvastext; border: 1px solid var(--line); }
  .modal h2 { margin: 0 0 4px; font-size: 16px; }
  .modal .sub { margin: 0 0 14px; font-size: 12px; opacity: .7; }
  .steps { display: flex; gap: 6px; margin-bottom: 16px; }
  .steps span { flex: 1; height: 4px; border-radius: 2px; background: var(--line); }
  .steps span.on { background: #FF4D00; }
  .step { display: none; }
  .step.on { display: block; }
  .mode-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .mode-card { border: 1px solid var(--line); border-radius: 10px; padding: 12px; cursor: pointer; }
  .mode-card.wide { grid-column: 1 / -1; }
  .brief-start { display: flex; justify-content: flex-end; margin: 0 0 10px; }
  .brief-start button { font: inherit; font-size: 13px; font-weight: 600; padding: 7px 14px; border-radius: 8px;
                        border: 1px solid var(--line); background: none; color: inherit; cursor: pointer; }
  .mode-card input { accent-color: #FF4D00; }
  .mode-card strong { display: block; font-size: 14px; margin: 4px 0; }
  .mode-card p { margin: 0; font-size: 12px; opacity: .75; }
  .field-row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; font-size: 13px; }
  .field-row > span { font-weight: 600; font-size: 12px; }
  .field-row input[type=text], .field-row input[type=number], .field-row textarea, .field-row select {
    font: inherit; font-size: 13px; padding: 7px 9px; border: 1px solid var(--line);
    border-radius: 8px; background: transparent; color: inherit; width: 100%; }
  .field-row textarea { min-height: 56px; resize: vertical; }
  .field-row .hint { font-weight: 400; font-size: 11px; opacity: .65; }
  .check-row > span:first-child { display: flex; gap: 7px; align-items: center; cursor: pointer; }
  .check-row input { accent-color: #FF4D00; }
  .check-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .check-grid label { display: flex; gap: 7px; align-items: center; font-size: 13px; }
  .check-grid input { accent-color: #FF4D00; }
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .wizard-nav { display: flex; gap: 8px; justify-content: flex-end; margin-top: 16px; }
  .wizard-nav button { font: inherit; font-size: 13px; padding: 8px 16px; border-radius: 8px;
                       border: 1px solid var(--line); background: none; color: inherit; cursor: pointer; }
  .wizard-nav button.primary { background: #FF4D00; border-color: #FF4D00; color: #fff; font-weight: 600; }
  .wizard-nav button:disabled { opacity: .4; cursor: not-allowed; }
  .wizard-err { color: #ff5c5c; font-size: 12px; min-height: 18px; margin-top: 8px; }
  .review-box { font-size: 13px; border: 1px solid var(--line); border-radius: 8px;
                padding: 10px 12px; margin-bottom: 12px; }
  .review-box dt { font-weight: 600; font-size: 11px; opacity: .7; }
  .review-box dd { margin: 0 0 8px; }
  .payload-box { font-size: 11px; white-space: pre-wrap; word-break: break-word;
                 border: 1px solid var(--line); border-radius: 8px; padding: 10px;
                 max-height: 220px; overflow-y: auto; }
  .fetch-banner { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 0 0 10px;
    padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px;
    background: color-mix(in srgb, currentColor 6%, transparent); font-size: 12px; }
  .fetch-banner[hidden] { display: none; }
  .fetch-banner strong { font-weight: 600; }
  .card.fetch-eligible { border-color: color-mix(in srgb, currentColor 40%, transparent); position: relative; }
  .card.fetch-eligible .thumb { outline: 2px solid color-mix(in srgb, currentColor 45%, transparent); outline-offset: -2px; }
  .card.fetch-eligible::after { content: 'fetch ≥50×'; position: absolute; top: 6px; right: 6px; z-index: 3;
    font-size: 10px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
    background: color-mix(in srgb, currentColor 18%, transparent); border: 1px solid var(--line); }
  .empty-filter { display: none; opacity: .7; margin: 24px 0; text-align: center; }
  .empty-filter.show { display: block; }
</style></head>
<body class="density-${esc(filters.density ?? 'medium')}">
${note ? `<p class="note">${esc(note)}</p>` : ''}
${cards.length ? toolbarHtml(filters) : ''}
<div class="fetch-banner" id="fetch-banner" hidden>
  <strong><span class="fetch-count">0</span> outliers ≥50× have no stored video.</strong>
  To play &amp; scrub them here, ask: “fetch videos for outliers ≥50×”.
</div>
 <div class="brief-start"><button type="button" id="exp-brief-start">New experiment from a brief — no source video</button></div>
 <div class="grid" id="grid">${body}</div>
 <p class="empty-filter" id="empty-filter">No videos match these filters. Lower the outlier threshold or min views.</p>
 <div class="exp-bar" id="exp-bar" role="region" aria-label="Experiment selection">
   <span id="exp-count">0 selected</span>
   <button type="button" class="clear" id="exp-clear">Clear</button>
   <button type="button" id="exp-start">New experiment →</button>
 </div>
 <div class="modal-backdrop" id="exp-modal" role="dialog" aria-modal="true" aria-label="New experiment survey">
   <div class="modal">
     <h2 id="exp-title">New experiment</h2>
     <p class="sub" id="exp-sub"></p>
     <div class="steps" aria-hidden="true"><span id="st-1"></span><span id="st-2"></span><span id="st-3"></span></div>
     <div class="step" id="step-1">
       <div class="mode-cards" role="radiogroup" aria-label="Experiment mode">
         <label class="mode-card"><input type="radio" name="exp-mode" value="edit" checked/>
           <strong>Edit slideshow</strong>
           <p>Edit overlay text or change the character. Keep everything else in the deck.</p></label>
         <label class="mode-card"><input type="radio" name="exp-mode" value="create"/>
           <strong>Create variations</strong>
           <p>Generate new versions: new hook, character, style or angle, picked by variable.</p></label>
         <label class="mode-card wide"><input type="radio" name="exp-mode" value="brief"/>
           <strong>Start from a brief — no source video</strong>
           <p>Write the goal and the per-slide direction yourself. Nothing is selected or analyzed; the brief is the spec.</p></label>
       </div>
     </div>
     <div class="step" id="step-2-edit">
       <div class="field-row"><span>Variable to edit (everything else stays locked)</span>
         <select id="edit-variable"><option value="hook">Overlay text</option><option value="character">Character</option></select></div>
       <div id="edit-character-fields" hidden>
         <div class="field-row"><span>Character direction</span>
           <textarea id="edit-character" maxlength="1000" placeholder="e.g. Short blond hair, keep wardrobe and expression"></textarea>
           <span class="hint">Describe visible casting changes. Keep the original text, style, setting and story.</span></div>
       </div>
       <div id="edit-copy-fields">
       <div class="field-row"><span>Hook (slide 1 text)</span>
         <input type="text" id="edit-hook" maxlength="200" placeholder="e.g. Stop eating blind"/>
         <span class="hint">The exact words on slide 1. Leave it alone to keep the original; type, then clear it, to strip the text.</span></div>
       <div id="edit-overlays"></div>
       </div>
       <div class="field-row"><span>Language</span>
         <input type="text" id="edit-lang" value="English" maxlength="80"/></div>
       <label class="field-row check-row"><span><input type="checkbox" id="edit-script-overlay"/> Draw the overlay text with code, not the AI model</span>
         <span class="hint">Slides are generated without any text and the words are added afterwards. Use it when slides are rejected for triggering the image provider's content filter. Text uses one standard style.</span></label>
     </div>
     <div class="step" id="step-2-create">
       <div class="field-row"><span>Goal</span>
         <input type="text" id="create-goal" maxlength="500" placeholder="e.g. Find a hook that beats the original"/>
         <span class="hint">What should the variations try to beat, and how will you judge?</span></div>
       <div class="field-row"><span>Test mode</span>
         <select id="create-test-mode"><option value="controlled">One-variable comparison</option><option value="exploration">Explore combinations</option></select>
         <span class="hint">Compare one change per variant, or explore several selected changes together.</span></div>
       <div class="field-row"><span>Variables to test (locked everything else)</span>
         <div class="check-grid" id="create-vars">
           <label><input type="checkbox" value="hook" checked/> hook</label>
           <label><input type="checkbox" value="character"/> character</label>
           <label><input type="checkbox" value="visualStyle"/> style</label>
           <label><input type="checkbox" value="caption"/> caption</label>
           <label><input type="checkbox" value="cta"/> cta</label>
           <label><input type="checkbox" value="concept"/> angle</label>
           <label><input type="checkbox" value="slides"/> slide structure</label>
         </div>
         <span class="hint">Angle retells the copy; slide structure changes the story. Both use exploration. Other variables follow your selected test mode.</span></div>
       <div class="field-row"><span id="create-direction-label">Creative direction</span>
         <textarea id="create-direction" maxlength="8000" placeholder="e.g. Same person and room, only the copy changes"></textarea>
         <span class="hint" id="create-direction-hint" hidden>Required. With no source video this is the whole spec: for each slide, the scene and the exact on-image text (up to 8000 characters).</span></div>
       <div id="brief-only-fields" hidden>
         <div class="field-row"><span>Locked constraints</span>
           <textarea id="create-locks" placeholder="One rule per line, e.g. No faces on any slide"></textarea>
           <span class="hint">Rules every variant must keep. One per line, up to 20.</span></div>
       </div>
       <div class="two-col">
         <div class="field-row"><span>Audience</span><input type="text" id="create-audience" maxlength="500"/></div>
         <div class="field-row"><span>Brand</span><input type="text" id="create-brand" maxlength="500"/></div>
       </div>
       <div class="two-col">
         <div class="field-row"><span>Language</span><input type="text" id="create-lang" value="English" maxlength="80"/></div>
         <div class="field-row"><span>Variants</span><input type="number" id="create-count" value="3" min="1" max="12"/></div>
       </div>
       <div class="two-col">
         <div class="field-row"><span>Slides each</span><input type="number" id="create-slides" value="5" min="3" max="8"/></div>
         <div class="field-row"><span>Max credits</span><input type="number" id="create-credits" value="200" min="1" max="10000"/></div>
       </div>
       <label class="field-row check-row"><span><input type="checkbox" id="create-script-overlay"/> Draw the overlay text with code, not the AI model</span>
         <span class="hint">Slides are generated without any text and the words are added afterwards. Use it when slides are rejected for triggering the image provider's content filter. Text uses one standard style.</span></label>
     </div>
     <div class="step" id="step-3">
       <dl class="review-box" id="exp-review"></dl>
       <div id="exp-host-payload-wrap" hidden>
         <p class="sub">This view cannot reach the server — paste this into chat to run it:</p>
         <pre class="payload-box" id="exp-host-payload"></pre>
       </div>
       <p class="wizard-err" id="exp-result" aria-live="polite"></p>
     </div>
     <p class="wizard-err" id="exp-err" aria-live="polite"></p>
     <div class="wizard-nav">
       <button type="button" id="exp-cancel">Cancel</button>
       <button type="button" id="exp-back">← Back</button>
       <button type="button" class="primary" id="exp-next">Next →</button>
     </div>
   </div>
 </div>
<script>
(function () {
  var PAGE_SIZES = { large: 6, medium: ${PAGE_SIZE_MEDIUM}, small: 24, list: 24 };
  var grid = document.getElementById('grid');
  var outlierEl = document.getElementById('f-outlier');
  var viewsEl = document.getElementById('f-views');
  var sortEl = document.getElementById('f-sort');
  var densityEl = document.getElementById('f-density');
  var mediaEl = document.getElementById('f-media');
  var analyzedEl = document.getElementById('f-analyzed');
  var countEl = document.getElementById('f-count');
  var emptyEl = document.getElementById('empty-filter');
  var prevEl = document.getElementById('f-prev');
  var nextEl = document.getElementById('f-next');
  var bannerEl = document.getElementById('fetch-banner');
  var FETCH_THRESHOLD = 50;
  if (!grid || !outlierEl) return;

  var page = 0;
  // The page window apply() last showed, plus its neighbours — what the asset
  // preloader (further down) warms. Declared here, not next to the loader,
  // because apply() runs before the rest of this IIFE has executed.
  var pageWindow = { current: [], next: [], prev: [] };
  var hostMedia = false;

  function pageSize() {
    var d = (densityEl && densityEl.value) || 'medium';
    return PAGE_SIZES[d] || PAGE_SIZES.medium;
  }

  function setDensity(d) {
    var body = document.body;
    body.className = body.className
      .replace(/\\bdensity-\\w+/g, '')
      .replace(/\\s+/g, ' ')
      .trim();
    body.classList.add('density-' + (d || 'medium'));
  }

  function allCards() {
    return Array.prototype.slice.call(grid.querySelectorAll('.card'));
  }

  function matches(card, minScore, minViews, needMedia, analyzedBy) {
    var score = parseFloat(card.getAttribute('data-score')) || 0;
    var views = parseInt(card.getAttribute('data-views'), 10) || 0;
    var hasMedia = card.getAttribute('data-has-media') === '1';
    if (analyzedBy) {
      // data-analyzed-by is the friendly backend key; "" means never analyzed.
      var ab = card.getAttribute('data-analyzed-by') || '';
      if (ab.indexOf(analyzedBy) !== 0) return false;
    }
    return score >= minScore && views >= minViews && (!needMedia || hasMedia);
  }

  function sortCards(list, sortBy) {
    return list.slice().sort(function (a, b) {
      var av = parseFloat(a.getAttribute('data-score')) || 0;
      var bv = parseFloat(b.getAttribute('data-score')) || 0;
      var aw = parseInt(a.getAttribute('data-views'), 10) || 0;
      var bw = parseInt(b.getAttribute('data-views'), 10) || 0;
      if (sortBy === 'analyzed') {
        // Most recently analyzed first — drives the "Analyzed by" filter.
        var aa = parseInt(a.getAttribute('data-analyzed-at'), 10) || 0;
        var ba = parseInt(b.getAttribute('data-analyzed-at'), 10) || 0;
        return ba - aa || bv - av;
      }
      if (sortBy === 'views') return bw - aw || bv - av;
      if (sortBy === 'newest') {
        var ap = parseInt(a.getAttribute('data-posted'), 10) || 0;
        var bp = parseInt(b.getAttribute('data-posted'), 10) || 0;
        return bp - ap || bv - av;
      }
      return bv - av || bw - aw;
    });
  }

  function apply(resetPage) {
    if (resetPage) page = 0;

    var minScore = parseFloat(outlierEl.value) || 0;
    var minViews = parseInt(viewsEl && viewsEl.value, 10) || 0;
    var analyzedBy = (analyzedEl && analyzedEl.value) || '';
    // "Analyzed by" is a one-control filter: picking a backend both narrows the
    // set and reorders it by recency (same as the site's Gallery page), so the
    // explicit sort select is ignored while it's active.
    var sortBy = analyzedBy ? 'analyzed' : (sortEl && sortEl.value) || 'outlier_score';
    var density = (densityEl && densityEl.value) || 'medium';
    var needMedia = mediaEl && mediaEl.checked;
    var ps = pageSize();
    var list = allCards();

    setDensity(density);

    // Partition: matching first (sorted), then non-matching.
    var matched = [];
    var rest = [];
    list.forEach(function (card) {
      if (matches(card, minScore, minViews, needMedia, analyzedBy)) matched.push(card);
      else rest.push(card);
    });
    matched = sortCards(matched, sortBy);

    // Tag fetch-eligible cards (outlier >= threshold, no stored video) and show
    // a banner so the caller can offer to download them. The banner count
    // respects the active filter (eligible within matched); the tag goes on
    // every eligible card so it appears whenever that card is paged into view.
    allCards().forEach(function (card) {
      var isElig = (parseFloat(card.getAttribute('data-score')) || 0) >= FETCH_THRESHOLD
        && card.getAttribute('data-has-media') !== '1';
      card.classList.toggle('fetch-eligible', isElig);
    });
    var eligibleShown = matched.filter(function (card) {
      return card.classList.contains('fetch-eligible');
    }).length;
    if (bannerEl) {
      bannerEl.hidden = eligibleShown === 0;
      if (eligibleShown > 0) {
        var c = bannerEl.querySelector('.fetch-count');
        if (c) c.textContent = String(eligibleShown);
      }
    }

    var totalPages = Math.max(1, Math.ceil(matched.length / ps) || 1);
    if (page >= totalPages) page = totalPages - 1;
    if (page < 0) page = 0;

    var start = page * ps;
    var end = start + ps;

    // Hide everyone, then show only this page of matches. Re-append so DOM order
    // matches sort (matched page slice first).
    list.forEach(function (card) { card.hidden = true; });
    matched.forEach(function (card, i) {
      card.hidden = !(i >= start && i < end);
      grid.appendChild(card);
    });
    rest.forEach(function (card) { grid.appendChild(card); });

    pageWindow = {
      current: matched.slice(start, end),
      next: matched.slice(end, end + ps),
      prev: start > 0 ? matched.slice(Math.max(0, start - ps), start) : [],
    };
    // A page/filter change is a fresh look: covers that exhausted their
    // retries on an earlier visit get another go.
    preloadPage(true);

    var shown = matched.length === 0 ? 0 : Math.min(end, matched.length) - start;
    var from = matched.length === 0 ? 0 : start + 1;
    var to = matched.length === 0 ? 0 : start + shown;

    if (countEl) {
      if (matched.length === 0) {
        countEl.textContent = '0 of ' + list.length + ' match';
      } else {
        countEl.textContent =
          from + '–' + to + ' of ' + matched.length +
          ' · p.' + (page + 1) + '/' + totalPages;
      }
    }
    if (prevEl) prevEl.disabled = page <= 0 || matched.length === 0;
    if (nextEl) nextEl.disabled = page >= totalPages - 1 || matched.length === 0;

    if (emptyEl) {
      if (matched.length === 0 && list.length > 0) emptyEl.classList.add('show');
      else emptyEl.classList.remove('show');
    }
  }

  function onFilterChange() { apply(true); }

  outlierEl.addEventListener('change', onFilterChange);
  if (viewsEl) viewsEl.addEventListener('change', onFilterChange);
  if (sortEl) sortEl.addEventListener('change', onFilterChange);
  if (densityEl) densityEl.addEventListener('change', onFilterChange);
  if (mediaEl) mediaEl.addEventListener('change', onFilterChange);
  if (analyzedEl) analyzedEl.addEventListener('change', onFilterChange);
  if (prevEl) prevEl.addEventListener('click', function () { page -= 1; apply(false); });
  if (nextEl) nextEl.addEventListener('click', function () { page += 1; apply(false); });
  apply(true);

  // ── Experiment survey: select slideshow cards, stepped wizard ──
  // Edit mode = one slideshow, exact overlay copy per slide (pixels locked).
  // Create mode = up to 20 slideshows, full variable survey. Brief mode = no
  // source video: the same survey fields plus a required direction, no selection. Browser route
  // POSTs the survey to this same page URL (the ?t= token authorises it);
  // inside an MCP host there is no fetch, so step 3 shows a payload the
  // caller pastes into chat instead.
  (function () {
    var bar = document.getElementById('exp-bar');
    var countEl2 = document.getElementById('exp-count');
    var modal = document.getElementById('exp-modal');
    if (!bar || !modal || !grid) return;
    var inHost = window.parent !== window;
    var selected = [];
    var step = 1;
    var mode = 'edit';

    function selCards() {
      return allCards().filter(function (c) {
        return selected.indexOf(c.getAttribute('data-video-id')) !== -1;
      });
    }
    function refreshBar() {
      countEl2.textContent = selected.length === 1 ? '1 slideshow selected' : selected.length + ' slideshows selected';
      bar.classList.toggle('show', selected.length > 0);
    }
    document.addEventListener('change', function (e) {
      var box = e.target && e.target.closest ? e.target.closest('[data-select-video]') : null;
      if (!box) return;
      var id = box.getAttribute('data-select-video');
      var card = box.closest('.card');
      if (box.checked) {
        if (selected.length >= 20) { box.checked = false; return; }
        if (selected.indexOf(id) === -1) selected.push(id);
        if (card) card.classList.add('selected');
      } else {
        selected = selected.filter(function (x) { return x !== id; });
        if (card) card.classList.remove('selected');
      }
      refreshBar();
    });
    document.getElementById('exp-clear').addEventListener('click', function () {
      selected = [];
      Array.prototype.forEach.call(document.querySelectorAll('[data-select-video]'), function (b) { b.checked = false; });
      Array.prototype.forEach.call(document.querySelectorAll('.card.selected'), function (c) { c.classList.remove('selected'); });
      refreshBar();
    });

    function err(msg) { document.getElementById('exp-err').textContent = msg || ''; }
    function setStep(n) {
      step = n;
      ['st-1', 'st-2', 'st-3'].forEach(function (id, i) {
        document.getElementById(id).className = i < n ? 'on' : '';
      });
      document.getElementById('step-1').className = 'step' + (n === 1 ? ' on' : '');
      document.getElementById('step-2-edit').className = 'step' + (n === 2 && mode === 'edit' ? ' on' : '');
      document.getElementById('step-2-create').className = 'step' + (n === 2 && (mode === 'create' || mode === 'brief') ? ' on' : '');
      document.getElementById('step-3').className = 'step' + (n === 3 ? ' on' : '');
      document.getElementById('exp-back').disabled = n === 1;
      document.getElementById('exp-next').textContent = n === 3 ? (inHost ? 'Copy payload' : 'Create draft') : 'Next →';
      err('');
    }
    function applyBriefCopy() {
      var brief = mode === 'brief';
      document.getElementById('brief-only-fields').hidden = !brief;
      document.getElementById('create-direction-hint').hidden = !brief;
      document.getElementById('create-direction-label').textContent = brief ? 'Direction (per-slide scene and copy)' : 'Creative direction';
      document.getElementById('exp-sub').textContent = brief
        ? 'No source video. The brief you write here is the spec — the plan step turns it into variants.'
        : selCards().length + ' slideshow' + (selCards().length === 1 ? '' : 's') + ' selected. Your copy seeds the planner — the plan step may rephrase it.';
    }
    function openModal(startMode) {
      var radio = document.querySelector('input[name=exp-mode][value=' + (startMode === 'brief' ? 'brief' : 'edit') + ']');
      if (radio) radio.checked = true;
      mode = startMode === 'brief' ? 'brief' : 'edit';
      applyBriefCopy();
      buildEditOverlays();
      setStep(startMode === 'brief' ? 2 : 1);
      modal.classList.add('show');
    }
    function buildEditOverlays() {
      var wrap = document.getElementById('edit-overlays');
      wrap.innerHTML = '';
      var hookBox = document.getElementById('edit-hook');
      hookBox.value = '';
      delete hookBox.dataset.touched;
      var cards = selCards();
      var n = cards.length
        ? Math.max.apply(null, cards.map(function (c) { return parseInt(c.getAttribute('data-slide-count'), 10) || 1; }))
        : 1;
      for (var i = 2; i <= n; i++) {
        var row = document.createElement('div');
        row.className = 'field-row';
        var label = document.createElement('span');
        label.textContent = 'Slide ' + i + ' text';
        var input = document.createElement('input');
        input.type = 'text'; input.id = 'edit-ov-' + i; input.maxLength = 200;
        input.placeholder = 'Untouched = keeps the original text';
        input.addEventListener('input', markTouched);
        var hint = document.createElement('span');
        hint.className = 'hint';
        hint.textContent = 'Exact words to replace the original. Leave it alone to keep it; type, then clear it, to strip the text.';
        row.appendChild(label); row.appendChild(input); row.appendChild(hint);
        wrap.appendChild(row);
      }
      wrap.dataset.slides = String(n);
    }
    function checkedVars() {
      return Array.prototype.map.call(
        document.querySelectorAll('#create-vars input:checked'), function (b) { return b.value; });
    }
    function num(id, dflt, min, max) {
      var v = parseInt((document.getElementById(id) || {}).value, 10);
      if (!Number.isFinite(v)) return dflt;
      return Math.min(max, Math.max(min, v));
    }
    function str(id) { return ((document.getElementById(id) || {}).value || '').trim(); }
    function forceScriptOverlay() {
      var box = document.getElementById(mode === 'edit' ? 'edit-script-overlay' : 'create-script-overlay');
      return !!(box && box.checked);
    }
    // Wraps buildPayload() so the per-mode builders stay unchanged: the box only
    // ever adds instructions.overlayMode = "script"; unchecked leaves the key out.
    function buildSurveyPayload() {
      var p = buildPayload();
      if (forceScriptOverlay()) p.instructions.overlayMode = 'script';
      return p;
    }
    // A box the user never typed in means "omitted": no override is emitted, so
    // the slide keeps its original text. A touched-then-emptied box is an
    // explicit blank and still strips. The two must never share a wire value.
    function markTouched(ev) { ev.target.dataset.touched = '1'; }
    function touched(id) {
      var el = document.getElementById(id);
      return !!(el && el.dataset && el.dataset.touched === '1');
    }
    function anyCopyTouched() {
      var n = parseInt(document.getElementById('edit-overlays').dataset.slides || '1', 10);
      if (touched('edit-hook')) return true;
      for (var i = 2; i <= n; i++) if (touched('edit-ov-' + i)) return true;
      return false;
    }

    function buildPayload() {
      var cards = selCards();
      var slideCount = cards.length
        ? Math.max.apply(null, cards.map(function (c) { return parseInt(c.getAttribute('data-slide-count'), 10) || 5; }))
        : 5;
      slideCount = Math.min(8, Math.max(3, slideCount));
      if (mode === 'edit') {
        if (str('edit-variable') === 'character') {
          return {
            videoIds: selected.slice(0, 1), surveyMode: 'edit',
            instructions: {
              goal: 'Edit the slideshow character, keeping the same overlay text, style, setting and story.',
              brand: '', audience: '', language: str('edit-lang') || 'English',
              direction: ${JSON.stringify(EDIT_CHARACTER_DIRECTION_PREFIX)} + str('edit-character') + '.',
              lockedConstraints: [], variables: ['character'], mode: 'controlled',
            },
            variantCount: 2, slideCount: slideCount, maxCredits: ${EDIT_MAX_CREDITS},
          };
        }
        var n = parseInt(document.getElementById('edit-overlays').dataset.slides || '1', 10);
        var overlays = [];
        for (var i = 2; i <= n; i++) overlays.push(touched('edit-ov-' + i) ? str('edit-ov-' + i) : null);
        var hook = touched('edit-hook') ? str('edit-hook') : null;
        // Slice ONCE, here, before either carrier is built. The direction field
        // is a capped field (2000 chars) of the same validated object, so an
        // unbounded prose makes a long deck uncreatable — the same refusal as an
        // unbounded key set, one field over. Slicing first keeps the prose and
        // copyOverrides describing the same slides, so the two carriers agree.
        overlays = overlays.slice(0, Math.min(overlays.length, Math.max(0, slideCount - 1)));
        // null is an omitted slide and is described as unchanged, never as
        // cleared; the wording matches the MCP tool's editSlideDirection.
        var lines = [hook === null
          ? 'Slide 1 (hook): unchanged — no new hook was requested'
          : 'Slide 1 (hook): "' + hook + '" (empty clears it too)'];
        overlays.forEach(function (t, k) {
          lines.push(t === null
            ? 'Slide ' + (k + 2) + ': unchanged — no new text was requested'
            : 'Slide ' + (k + 2) + ': "' + t + '"' + (t ? '' : ' (strip — no text)'));
        });
        // The exact requested copy also travels as structured values. The prose
        // above is only the planner's hint; without these the requested words
        // reach the renderer as whatever the model felt like writing.
        // The form still offers a box for every SOURCE slide — the user must be
        // able to blank a CTA slide the experiment may drop — but the emission
        // is bounded by the clamped slideCount this payload declares, so a long
        // deck (TikTok runs to 35 photos) cannot emit more keys than the
        // experiment can hold and be refused at create time. The server-side
        // clamp still covers whatever the derived count drops below this one,
        // and reports it as a notice.
        // Only touched slides get a key: property presence is the whole signal,
        // so an untouched slide is absent here, not "".
        var copyOverrides = {};
        if (hook !== null) copyOverrides['0'] = hook;
        overlays.forEach(function (t, k) { if (t !== null) copyOverrides[String(k + 1)] = t; });
        return {
          videoIds: selected.slice(0, 1),
          surveyMode: 'edit',
          instructions: {
            goal: 'Edit the slideshow overlay text, keeping the same images.',
            brand: '', audience: '', language: str('edit-lang') || 'English',
            direction: 'Render the exact overlay texts. ' + lines.join(' '),
            lockedConstraints: [],
            variables: ['hook'], mode: 'controlled',
            copyOverrides: copyOverrides,
          },
          variantCount: 2, slideCount: slideCount, maxCredits: ${EDIT_MAX_CREDITS},
        };
      }
      var vars = checkedVars();
      var exploratory = str('create-test-mode') === 'exploration' || vars.indexOf('concept') !== -1 || vars.indexOf('slides') !== -1;
      if (mode === 'brief') {
        return {
          surveyMode: 'brief',
          instructions: {
            goal: str('create-goal'),
            brand: str('create-brand'), audience: str('create-audience'),
            language: str('create-lang') || 'English',
            direction: str('create-direction'),
            lockedConstraints: str('create-locks').split('\\n').map(function (l) { return l.trim(); }).filter(Boolean).slice(0, 20),
            variables: vars, mode: exploratory ? 'exploration' : 'controlled',
          },
          variantCount: num('create-count', 3, 1, 12),
          slideCount: num('create-slides', 5, 3, 8),
          maxCredits: num('create-credits', 200, 1, 10000),
        };
      }
      return {
        videoIds: selected.slice(0, 20),
        surveyMode: 'create',
        instructions: {
          goal: str('create-goal'),
          brand: str('create-brand'), audience: str('create-audience'),
          language: str('create-lang') || 'English',
          direction: str('create-direction'),
          lockedConstraints: [],
          variables: vars, mode: exploratory ? 'exploration' : 'controlled',
        },
        variantCount: num('create-count', 3, 1, 12),
        slideCount: num('create-slides', slideCount, 3, 8),
        maxCredits: num('create-credits', 200, 1, 10000),
      };
    }

    // sourceSlides is display-only and is passed separately, never attached to
    // the payload: create mode copies the whole object into the host/chat box,
    // so a property here would be pasted as a parameter that does not exist.
    function reviewHtml(p, sourceSlides) {
      if (p.surveyMode === 'brief') {
        return [
          ['Mode', 'Start from a brief (no source video)'],
          ['Goal', p.instructions.goal || '—'],
          ['Variables', p.instructions.variables.join(', ')],
          ['Test mode', p.instructions.mode === 'exploration' ? 'Explore combinations' : 'One-variable comparison'],
          ['Variants', String(p.variantCount)],
          ['Slides each', String(p.slideCount)],
          ['Direction', p.instructions.direction || '—'],
          ['Overlay text', p.instructions.overlayMode === 'script' ? 'Drawn by code after the image is generated' : 'Drawn by the image model'],
          ['Max credits', String(p.maxCredits)],
          ['Cost now', 'Nothing — this creates a draft. Planning and rendering spend credits later.'],
        ].map(function (r) {
          return '<dt>' + r[0] + '</dt><dd>' + String(r[1]).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</dd>';
        }).join('');
      }
      var rows = [
        ['Mode', p.surveyMode === 'edit' ? (p.instructions.variables[0] === 'character' ? 'Edit slideshow (new character, original text)' : 'Edit slideshow (same images, new text)') : 'Create variations'],
        ['Videos', p.videoIds.length + ' slideshow' + (p.videoIds.length === 1 ? '' : 's')],
        ['Variables', p.instructions.variables.join(', ')],
        ['Slides each', String(p.slideCount)],
      ];
      if (p.surveyMode === 'create') {
        rows.push(['Test mode', p.instructions.mode === 'exploration' ? 'Explore combinations' : 'One-variable comparison']);
        rows.push(['Variants', String(p.variantCount)]);
        rows.push(['Goal', p.instructions.goal || '—']);
      } else {
        rows.push(['Direction', p.instructions.direction]);
        var ovr = p.instructions.copyOverrides;
        if (ovr) {
          var upTo = sourceSlides ? Math.min(p.slideCount, sourceSlides) : p.slideCount;
          var kept = [], stripped = [];
          for (var s = 0; s < upTo; s++) {
            if (ovr[String(s)] === undefined) kept.push(s + 1);
            else if (ovr[String(s)] === '') stripped.push(s + 1);
          }
          var slidesOf = function (a) { return (a.length === 1 ? 'Slide ' : 'Slides ') + a.join(', '); };
          rows.push(['Original text kept', kept.length ? slidesOf(kept) + ' — not edited, so the original text stays.' : 'None — every slide has new text.']);
          if (stripped.length) rows.push(['Text removed', slidesOf(stripped) + ' — you cleared ' + (stripped.length === 1 ? 'it' : 'them') + ', so no text is rendered.']);
        }
        // This row only knows the wizard's own clamp, which runs client-side. The
        // server derives the effective count separately and can come back lower
        // (a deck whose last slide reads like a call to action is planned one
        // slide shorter). That later drop is reported by the planning notice, not
        // here, so treat this row as the floor and not the whole story.
        if (sourceSlides && sourceSlides > p.slideCount) {
          rows.push(['Not rendered', (sourceSlides === p.slideCount + 1 ? 'Slide ' : 'Slides ')
            + (p.slideCount + 1) + (sourceSlides > p.slideCount + 1 ? '–' + sourceSlides : '')
            + ' of this deck will not be rendered, so copy typed there is ignored.']);
        }
      }
      rows.push(['Overlay text', p.instructions.overlayMode === 'script' ? 'Drawn by code after the image is generated' : 'Drawn by the image model']);
      rows.push(['Max credits', String(p.maxCredits)]);
      rows.push(['Cost now', 'Nothing — this creates a draft. Planning and rendering spend credits later.']);
      return rows.map(function (r) {
        return '<dt>' + r[0] + '</dt><dd>' + String(r[1]).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</dd>';
      }).join('');
    }

    function validate() {
      if (mode === 'brief') {
        if (!str('create-goal')) return 'Describe the goal — what should the experiment find out?';
        if (!str('create-direction')) return 'Write the direction — with no source video it is the whole spec (per-slide scene and copy).';
        if (!checkedVars().length) return 'Pick at least one variable to test.';
        return '';
      }
      if (!selected.length) return 'Select at least one slideshow first.';
      if (mode === 'edit') {
        if (selected.length !== 1) return 'Edit mode works on exactly one slideshow — deselect down to one, or switch to Create.';
        if (str('edit-variable') === 'character') return str('edit-character') ? '' : 'Describe the character casting change.';
        if (!anyCopyTouched()) return 'Edit the text of at least one slide — slides you leave alone keep their original text.';
      } else {
        if (!str('create-goal')) return 'Describe the goal — what should the variations try to beat?';
        if (!checkedVars().length) return 'Pick at least one variable to test.';
      }
      return '';
    }

    document.getElementById('exp-start').addEventListener('click', function () { openModal('edit'); });
    document.getElementById('exp-brief-start').addEventListener('click', function () { openModal('brief'); });
    document.getElementById('edit-hook').addEventListener('input', markTouched);
    document.getElementById('edit-variable').addEventListener('change', function () {
      var characterEdit = str('edit-variable') === 'character';
      document.getElementById('edit-copy-fields').hidden = characterEdit;
      document.getElementById('edit-character-fields').hidden = !characterEdit;
    });
    document.getElementById('exp-cancel').addEventListener('click', function () {
      modal.classList.remove('show');
    });
    document.getElementById('exp-back').addEventListener('click', function () {
      if (step > 1) setStep(step - 1);
    });
    Array.prototype.forEach.call(document.querySelectorAll('input[name=exp-mode]'), function (r) {
      r.addEventListener('change', function () { mode = r.value; applyBriefCopy(); });
    });
    document.getElementById('exp-next').addEventListener('click', function () {
      var res = document.getElementById('exp-result');
      res.textContent = '';
      if (step === 1) {
        mode = (document.querySelector('input[name=exp-mode]:checked') || {}).value || 'edit';
        applyBriefCopy();
        if (mode === 'edit' && selected.length !== 1) {
          err('Edit mode needs exactly one selected slideshow (you have ' + selected.length + ').');
          return;
        }
        if (mode === 'edit') buildEditOverlays();
        setStep(2);
        return;
      }
      if (step === 2) {
        var problem = validate();
        if (problem) { err(problem); return; }
        var p = buildSurveyPayload();
        var srcSlides = parseInt(document.getElementById('edit-overlays').dataset.slides || '0', 10) || 0;
        document.getElementById('exp-review').innerHTML = reviewHtml(p, srcSlides);
        document.getElementById('exp-host-payload-wrap').hidden = !inHost;
        if (inHost) {
          var chatPayload;
          if (mode === 'edit' && p.instructions.variables[0] === 'character') {
            chatPayload = {
              mode: 'edit', videoIds: p.videoIds, variables: ['character'], character: str('edit-character'),
              language: p.instructions.language, slideCount: p.slideCount, maxCredits: p.maxCredits,
            };
            if (p.instructions.overlayMode) chatPayload.overlayMode = p.instructions.overlayMode;
          } else if (mode === 'edit') {
            // An edit must be pasted as mode:"edit" with hook/overlayTexts.
            // Dropping surveyMode alone left the call with no mode at all, so it
            // fell through to create mode and became a prose-only experiment.
            var ov = p.instructions.copyOverrides || {};
            // overlayTexts is POSITIONAL, so an untouched slide between two
            // edited ones is a null entry ("leave unchanged"), never "".
            var last = 0;
            Object.keys(ov).forEach(function (key) { if (Number(key) > last) last = Number(key); });
            var ovs = [];
            for (var k = 1; k <= last; k++) ovs.push(ov[String(k)] !== undefined ? ov[String(k)] : null);
            chatPayload = { mode: 'edit', videoIds: p.videoIds };
            if (ov['0'] !== undefined) chatPayload.hook = ov['0'];
            chatPayload.overlayTexts = ovs;
            chatPayload.language = p.instructions.language;
            chatPayload.slideCount = p.slideCount;
            chatPayload.maxCredits = p.maxCredits;
            if (p.instructions.overlayMode) chatPayload.overlayMode = p.instructions.overlayMode;
          } else {
            chatPayload = Object.assign({}, p);
            delete chatPayload.surveyMode;
            if (mode === 'brief') chatPayload.mode = 'brief';
          }
          document.getElementById('exp-host-payload').textContent =
            // The separator is written as an escaped backslash-n, not a real
            // newline: this string lives inside the page's inline script, and a
            // literal newline inside a single-quoted JS string is a SyntaxError
            // that stops EVERY handler on the gallery page from registering.
            // Escaped here, the served JS reads it as the newline it should be.
            'Create this slideshow experiment with the create_experiment tool:\\n' + JSON.stringify(chatPayload, null, 2);
        }
        setStep(3);
        return;
      }
      // Step 3: submit (browser) or copy (host).
      var payload = buildSurveyPayload();
      if (inHost) {
        var ta = document.getElementById('exp-host-payload');
        try {
          var done = function () { res.textContent = 'Copied — paste it into chat to run.'; };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(ta.textContent).then(done, function () { res.textContent = 'Copy manually from the box above.'; });
          } else { res.textContent = 'Copy manually from the box above.'; }
        } catch (e) { res.textContent = 'Copy manually from the box above.'; }
        return;
      }
      var btn = document.getElementById('exp-next');
      btn.disabled = true;
      res.textContent = 'Creating draft…';
      fetch(window.location.pathname + window.location.search, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ survey: payload }),
      }).then(function (r) {
        return r.json().then(function (j) { return { ok: r.ok, body: j }; });
      }).then(function (out) {
        btn.disabled = false;
        if (!out.ok) {
          res.textContent = 'Could not create: ' + ((out.body && out.body.error) || 'request failed')
            + ((out.body && out.body.message) ? ' — ' + out.body.message : '');
          return;
        }
        var e = out.body.experiment || {};
        var est = out.body.estimate && out.body.estimate.plan;
        res.textContent = 'Draft ' + (e.id || '').slice(0, 8) + ' created.' +
          (est ? ' Planning costs ~' + est.totalCredits + ' credits.' : '') +
          ' Run Plan, then Generate, from the experiment.';
      }).catch(function () {
        btn.disabled = false;
        res.textContent = 'Could not create: request failed.';
      });
    });
  })();

  // ── MCP Apps host link (minimal client) ──
  // Mirrors @modelcontextprotocol/ext-apps' PostMessageTransport + App.connect()
  // for exactly what this page needs: the ui/initialize handshake and proxied
  // resources/read calls (covers + MP4s as base64 blobs — the ext-apps
  // video-resource-server pattern). A full SDK bundle is ~300KB per gallery
  // render; this block is the whole client. Any failure leaves the fallback
  // rendering (direct thumb/media URLs) untouched.
  var MCP = (function () {
    if (window.parent === window) {
      // Browser route (signed /gallery link, preview script): not framed, so
      // there is no host to handshake with — never start a timeout.
      return {
        ready: function () { return Promise.resolve(false); },
        canReadResources: function () { return false; },
        readResource: null,
      };
    }
    var nextId = 1;
    var pending = {};
    var initPromise = null;
    var canRead = false;

    function send(msg) { window.parent.postMessage(msg, '*'); }

    function request(method, params, timeoutMs) {
      return new Promise(function (resolve, reject) {
        var id = nextId++;
        var timer = setTimeout(function () {
          delete pending[id];
          reject(new Error(method + ' timed out'));
        }, timeoutMs || 20000);
        pending[id] = { resolve: resolve, reject: reject, timer: timer };
        send({ jsonrpc: '2.0', id: id, method: method, params: params });
      });
    }

    window.addEventListener('message', function (ev) {
      if (ev.source !== window.parent) return;
      var d = ev.data;
      if (!d || d.jsonrpc !== '2.0') return;
      if (d.method != null && d.id != null) {
        // Host→app requests: answer ping, decline anything else so the host
        // never hangs on a view that implements no app-side handlers.
        if (d.method === 'ping') send({ jsonrpc: '2.0', id: d.id, result: {} });
        else send({ jsonrpc: '2.0', id: d.id, error: { code: -32601, message: 'Not implemented: ' + d.method } });
        return;
      }
      if (d.id == null) return; // notifications carry no id — nothing pending
      var p = pending[d.id];
      if (!p) return;
      clearTimeout(p.timer);
      delete pending[d.id];
      if (d.error) p.reject(new Error(d.error.message || 'request failed'));
      else p.resolve(d.result);
    });

    // The SDK's App does this by default (autoResize). Without it the host has
    // no content height and leaves the iframe at the 150px default — the
    // gallery renders as a cropped strip with an inner scrollbar. Same
    // measurement as the SDK: html at max-content, batched per frame, only
    // sent on change.
    function setupAutoResize() {
      var queued = false, lastW = 0, lastH = 0;
      function measure() {
        if (queued) return;
        queued = true;
        requestAnimationFrame(function () {
          queued = false;
          var html = document.documentElement;
          var prev = html.style.height;
          html.style.height = 'max-content';
          var h = Math.ceil(html.getBoundingClientRect().height);
          html.style.height = prev;
          var w = Math.ceil(window.innerWidth);
          if (w === lastW && h === lastH) return;
          lastW = w; lastH = h;
          send({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: w, height: h } });
        });
      }
      measure();
      if (typeof ResizeObserver === 'undefined') return;
      var ro = new ResizeObserver(measure);
      ro.observe(document.documentElement);
      ro.observe(document.body);
    }

    function ready() {
      if (initPromise) return initPromise;
      initPromise = request('ui/initialize', {
        appInfo: { name: 'slashloop-gallery', version: '1.0.0' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      }, 5000).then(function (res) {
        // resources/read proxying is opt-in on the host side; without it the
        // blob pattern is unreachable and direct URLs are the only path.
        canRead = Boolean(res && res.hostCapabilities && res.hostCapabilities.serverResources);
        send({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
        setupAutoResize();
        return canRead;
      }, function () { return false; });
      return initPromise;
    }

    return {
      ready: ready,
      canReadResources: function () { return canRead; },
      readResource: function (uri, timeoutMs) { return request('resources/read', { uri: uri }, timeoutMs); },
    };
  })();

  function resourceObjectUrl(res) {
    var c = res && res.contents && res.contents[0];
    if (!c || !c.blob) return null;
    var bin = atob(c.blob);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: c.mimeType || 'application/octet-stream' }));
  }

  function removeOverlay(v) {
    var wrap = v.parentNode;
    var o = wrap && wrap.querySelector('.play-overlay');
    if (o) o.remove();
  }

  /** Load an MP4 through the host channel and point the player at the blob. */
  function loadViaHost(v) {
    if (v.dataset.hostLoaded === '1') return Promise.resolve(true);
    if (v.dataset.hostLoading === '1') return v._hostPromise || Promise.resolve(false);
    var uri = v.dataset.videoUri;
    if (!uri || !MCP.canReadResources()) return Promise.resolve(false);
    v.dataset.hostLoading = '1';
    // MP4 blobs ride base64 over postMessage — far slower than a cover, so
    // they get their own, longer deadline. The overlay is NOT removed here:
    // a background prefetch must leave the cover + ▶ in place (the player is
    // hidden until it plays), and the 'play' listener removes it on play.
    v._hostPromise = MCP.readResource(uri, VIDEO_TIMEOUT_MS).then(function (res) {
      var url = resourceObjectUrl(res);
      if (!url) throw new Error('resource read returned no blob');
      v.src = url;
      v.dataset.hostLoaded = '1';
      v.dataset.hostLoading = '0';
      return true;
    }).catch(function (err) {
      v.dataset.hostLoading = '0';
      // Restore the signed URL — hosts that honour resourceDomains can still
      // stream it directly even when the blob path failed.
      if (v.dataset.fallbackSrc) v.src = v.dataset.fallbackSrc;
      throw err;
    });
    return v._hostPromise;
  }

  function attachPlayOverlay(v) {
    var wrap = v.parentNode;
    if (!wrap || wrap.querySelector('.play-overlay')) return;
    var o = document.createElement('div');
    o.className = 'play-overlay';
    o.setAttribute('role', 'button');
    o.setAttribute('aria-label', 'Play — loads through the conversation');
    o.title = 'Play — loads through the conversation';
    var g = document.createElement('span');
    g.className = 'glyph';
    g.textContent = '▶';
    o.appendChild(g);
    o.addEventListener('click', function () {
      if (!MCP.canReadResources() || !v.dataset.videoUri) {
        // Direct URL (browser route, or host without resource proxying).
        removeOverlay(v);
        v.play().catch(function () {});
        return;
      }
      loadViaHost(v).then(function (ok) {
        if (ok) v.play().catch(function () {});
      }).catch(function () {
        // Blob path failed; the signed URL (if restored) takes over.
        removeOverlay(v);
        v.play().catch(function () {});
      });
    });
    wrap.appendChild(o);
  }

  // ── Asset preloader (SLA-2001) ──
  // Why covers went missing past ~10 posts: the old loader fired one
  // resources/read per cover the moment its card intersected. The host
  // auto-resizes this iframe to its full content height, so EVERY card on the
  // page intersects at once — 12–24 concurrent base64 reads through a host
  // proxy that serialises them. The tail hit the 20s request timeout, and the
  // observer had already unobserved those cards, so they never retried.
  //
  // The pattern now: one bounded, prioritised queue for every host blob read.
  //   hi — covers on the page being shown (in display order)
  //   lo — this page's first videos, then next/previous page covers, so
  //        Prev/Next lands on covers that are already there
  // Failed covers retry with backoff; a page/filter change resets their tries.
  // Intent (hover, focus, touch on a card) jumps that card's video to the
  // front. Video prefetch is capped per render (egress is metered) and skipped
  // under Save-Data. Outside a host the same window is warmed with plain
  // browser hints: eager <img> loading and preload="metadata" on videos.
  var COVER_TIMEOUT_MS = 30000;
  var VIDEO_TIMEOUT_MS = 120000;
  var COVER_RETRIES = 3;
  var VIDEO_PREFETCH_PER_PAGE = 2;
  var VIDEO_PREFETCH_BUDGET = 6;
  var videoPrefetched = 0;
  // Until the host handshake settles we don't know which path media takes;
  // warming direct URLs that host mode is about to strip would be wasted egress.
  var mediaModeKnown = false;
  var saveData = Boolean(navigator.connection && navigator.connection.saveData);

  // ASSET_QUEUE_START
  /**
   * Bounded two-lane work queue. Jobs are { key, video, run }, run returning a
   * promise. At most 'limit' jobs run at once and at most one of them is a
   * video. reset() drops queued (not running) work so the caller can re-plan
   * whenever the visible page changes; front() moves a job to the head of hi;
   * remove() drops one queued job by key.
   */
  function createAssetQueue(limit) {
    var lanes = { hi: [], lo: [] };
    var running = {};
    var active = 0;
    var videoActive = 0;
    function has(key) {
      if (running[key]) return true;
      return lanes.hi.some(function (j) { return j.key === key; })
        || lanes.lo.some(function (j) { return j.key === key; });
    }
    function take() {
      var order = [lanes.hi, lanes.lo];
      for (var l = 0; l < order.length; l++) {
        var lane = order[l];
        for (var i = 0; i < lane.length; i++) {
          if (lane[i].video && videoActive > 0) continue;
          return lane.splice(i, 1)[0];
        }
      }
      return null;
    }
    function pump() {
      while (active < limit) {
        var job = take();
        if (!job) return;
        active++;
        if (job.video) videoActive++;
        running[job.key] = true;
        (function (j) {
          var done = function () {
            active--;
            if (j.video) videoActive--;
            delete running[j.key];
            pump();
          };
          var p;
          try { p = Promise.resolve(j.run()); } catch (err) { p = Promise.reject(err); }
          p.then(done, done);
        })(job);
      }
    }
    return {
      add: function (lane, job) {
        if (has(job.key)) return false;
        lanes[lane].push(job);
        pump();
        return true;
      },
      front: function (job) {
        if (running[job.key]) return;
        lanes.hi = lanes.hi.filter(function (j) { return j.key !== job.key; });
        lanes.lo = lanes.lo.filter(function (j) { return j.key !== job.key; });
        lanes.hi.unshift(job);
        pump();
      },
      reset: function () { lanes.hi = []; lanes.lo = []; },
      remove: function (key) {
        lanes.hi = lanes.hi.filter(function (j) { return j.key !== key; });
        lanes.lo = lanes.lo.filter(function (j) { return j.key !== key; });
      },
      size: function () { return lanes.hi.length + lanes.lo.length + active; },
    };
  }
  // ASSET_QUEUE_END

  var assetQueue = createAssetQueue(4);

  function coverEl(card) {
    return card.querySelector('.media [data-cover-uri]');
  }

  function coverJob(card) {
    var key = 'c:' + card.getAttribute('data-video-id');
    return {
      key: key,
      video: false,
      run: function () {
        var el = coverEl(card);
        if (!el || el.dataset.coverState === 'done') return null;
        // The direct stored URL already painted (the host honoured
        // resourceDomains): nothing to fetch over the channel.
        if (el.tagName === 'IMG' && el.complete && el.naturalWidth > 0) {
          el.dataset.coverState = 'done';
          return null;
        }
        var uri = el.dataset.coverUri;
        return MCP.readResource(uri, COVER_TIMEOUT_MS).then(function (res) {
          var url = resourceObjectUrl(res);
          if (!url) throw new Error('no cover blob');
          var img = document.createElement('img');
          img.className = 'thumb';
          img.alt = '';
          img.src = url;
          img.dataset.coverUri = uri;
          img.dataset.coverState = 'done';
          el.replaceWith(img);
        }).catch(function () {
          // Keep whatever was there (direct URL or placeholder) and retry with
          // backoff, but only while the card is still in the page window.
          var tries = (parseInt(el.dataset.coverTries, 10) || 0) + 1;
          el.dataset.coverTries = String(tries);
          if (tries >= COVER_RETRIES) return;
          setTimeout(function () {
            if (pageWindow.current.indexOf(card) !== -1) assetQueue.front(coverJob(card));
            else if (pageWindow.next.indexOf(card) !== -1 || pageWindow.prev.indexOf(card) !== -1) {
              assetQueue.add('lo', coverJob(card));
            }
          }, 500 * Math.pow(2, tries));
        });
      },
    };
  }

  function wantsCover(card) {
    var el = coverEl(card);
    if (!el || el.dataset.coverState === 'done') return false;
    return (parseInt(el.dataset.coverTries, 10) || 0) < COVER_RETRIES;
  }

  function hostVideo(card) {
    var v = card.querySelector('video.player');
    return v && v.dataset.videoUri && v.dataset.hostLoaded !== '1' ? v : null;
  }

  function videoJob(v) {
    return {
      key: 'v:' + v.id,
      video: true,
      run: function () { return loadViaHost(v).catch(function () {}); },
    };
  }

  /** Direct-URL warming: browser route, or a host without resource reads. */
  function warmDirect(cards, withVideo) {
    var warmed = 0;
    cards.forEach(function (card) {
      var img = card.querySelector('.media img.thumb');
      if (img && img.loading === 'lazy') img.loading = 'eager';
      if (!withVideo || warmed >= VIDEO_PREFETCH_PER_PAGE || saveData) return;
      var v = card.querySelector('video.player');
      if (v && v.getAttribute('src') && v.preload === 'none') {
        v.preload = 'metadata';
        warmed++;
      }
    });
  }

  /** Re-plan the queue around the page apply() just showed. */
  function preloadPage(resetTries) {
    // apply() runs once before this section has executed; the call at the end
    // of the section catches that first page up.
    if (!assetQueue || !mediaModeKnown) return;
    if (!hostMedia) {
      warmDirect(pageWindow.current, true);
      warmDirect(pageWindow.next, false);
      warmDirect(pageWindow.prev, false);
      return;
    }
    assetQueue.reset();
    if (resetTries) {
      pageWindow.current.forEach(function (card) {
        var el = coverEl(card);
        if (el && el.dataset.coverState !== 'done') el.dataset.coverTries = '0';
      });
    }
    pageWindow.current.forEach(function (card) {
      if (wantsCover(card)) assetQueue.add('hi', coverJob(card));
    });
    if (!saveData) {
      var queuedVideos = 0;
      pageWindow.current.forEach(function (card) {
        if (queuedVideos >= VIDEO_PREFETCH_PER_PAGE || videoPrefetched >= VIDEO_PREFETCH_BUDGET) return;
        var v = hostVideo(card);
        if (v && v.dataset.hostLoading !== '1' && assetQueue.add('lo', videoJob(v))) {
          queuedVideos++;
          videoPrefetched++;
        }
      });
    }
    pageWindow.next.concat(pageWindow.prev).forEach(function (card) {
      if (wantsCover(card)) assetQueue.add('lo', coverJob(card));
    });
  }

  /**
   * Hover / focus / touch on a card: that's the next video likely played.
   * A short dwell filters out a mouse sweeping across the grid, and only the
   * latest intent stays queued — sweeping 24 cards never queues 24 MP4s.
   */
  var intentTimer = null;
  var intentCard = null;
  var intentKey = null;
  function onIntent(e) {
    var card = e.target && e.target.closest ? e.target.closest('.card') : null;
    if (!card || card.hidden || card === intentCard || !mediaModeKnown) return;
    intentCard = card;
    clearTimeout(intentTimer);
    intentTimer = setTimeout(function () {
      if (intentCard !== card) return;
      if (hostMedia) {
        if (wantsCover(card)) assetQueue.front(coverJob(card));
        var v = hostVideo(card);
        if (!v || v.dataset.hostLoading === '1') return;
        var job = videoJob(v);
        if (intentKey && intentKey !== job.key) assetQueue.remove(intentKey);
        intentKey = job.key;
        assetQueue.front(job);
        return;
      }
      var dv = card.querySelector('video.player');
      if (dv && dv.getAttribute('src') && dv.preload !== 'auto') dv.preload = 'auto';
    }, e.type === 'pointerover' ? 150 : 0);
  }
  grid.addEventListener('pointerover', onIntent, { passive: true });
  grid.addEventListener('focusin', onIntent);
  grid.addEventListener('touchstart', onIntent, { passive: true });

  function activateHostMode() {
    // Video: strip the direct src (kept as fallback) and stack a play overlay
    // on every player so the first play loads through resources/read.
    allCards().forEach(function (card) {
      var v = card.querySelector('video.player');
      if (!v || !v.dataset.videoUri) return;
      var src = v.getAttribute('src');
      if (src) {
        v.dataset.fallbackSrc = src;
        v.removeAttribute('src');
      }
      attachPlayOverlay(v);
    });
    hostMedia = true;
  }

  // Every player starts hidden behind its cover with a play overlay; the
  // first play (overlay click or key-moment seek) reveals it.
  allCards().forEach(function (card) {
    var v = card.querySelector('video.player');
    if (!v) return;
    attachPlayOverlay(v);
    v.addEventListener('play', function () {
      removeOverlay(v);
      var m = v.closest('.media');
      if (m) m.classList.add('playing');
    });
  });

  MCP.ready().then(function (ok) {
    if (ok && MCP.canReadResources()) activateHostMode();
    mediaModeKnown = true;
    preloadPage(true);
  });

  // Copy ID: puts the raw video id on the clipboard so it can be pasted into
  // an agent chat. The host iframe may deny the async Clipboard API, so fall
  // back to execCommand on a throwaway textarea, then to a prompt() box.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('[data-copy-id]') : null;
    if (!btn) return;
    var id = btn.dataset.copyId;
    var flash = function (label) {
      btn.textContent = label;
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(function () { btn.textContent = 'Copy ID'; }, 1500);
    };
    var legacy = function () {
      var ta = document.createElement('textarea');
      ta.value = id;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (err) {}
      document.body.removeChild(ta);
      if (ok) flash('Copied');
      else { try { window.prompt('Copy this video ID:', id); } catch (err) {} flash('Copy ID'); }
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(id).then(function () { flash('Copied'); }, legacy);
        return;
      }
    } catch (err) {}
    legacy();
  });

  // Key-moment seek: one source per video, seek without re-fetch. In host
  // mode the first seek rides the same blob load as play.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.moment') : null;
    if (!btn) return;
    var v = document.getElementById('v-' + btn.dataset.video);
    if (!v) return;
    var t = parseFloat(btn.dataset.t) || 0;
    var go = function () { try { v.currentTime = t; v.play(); } catch (err) {} };
    var whenReady = function () {
      if (v.readyState >= 1) go();
      else v.addEventListener('loadedmetadata', go, { once: true });
    };
    if (v.dataset.videoUri && v.dataset.hostLoaded !== '1' && MCP.canReadResources()) {
      loadViaHost(v).then(function (ok) {
        if (ok) whenReady();
        else { v.load(); whenReady(); }
      }).catch(function () { whenReady(); });
      return;
    }
    whenReady();
    if (v.readyState < 1) v.load();
  });
})();
</script>
</body></html>`;
}
