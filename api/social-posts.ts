// /api/social/posts — scheduled submissions.
//
//   GET    /api/social/posts?from=&to=   → groups in the epoch range (calendar feed)
//          &accounts=mine narrows an invited member's feed to the accounts
//          they connected (SLA-2003); owners always get the full feed.
//          The reply's accountsFilter says whether narrowing is available
//          to this caller and whether it was applied.
//          &lane=a&lane=b keeps only the posts on accounts in those lanes,
//          whoever connected them (an empty &lane= is the accounts without
//          one); &include=lanes adds `lanes`, the ones there are to pick from.
//   POST   /api/social/posts             → create a submission: one row per platform
//   PATCH  /api/social/posts?id=<group>  → reschedule a group (409 while PROCESSING;
//          400 time_in_past before now + 4 min, src/social/publish-window.ts);
//          body {thumbnail, postId?} sets the cover, also on published YouTube posts
//          body {state:'DRAFT'} takes a queued group back to draft (keeps its time);
//          body {state:'QUEUE', publishDate} schedules a draft — or hands a manual
//          group's unposted posts back to the auto-poster (SLA-1956);
//          body {state:'MANUAL', postId?, releaseUrl?, releaseUrls?} marks it posted manually;
//          each link lands only on the post of its own platform
//          body {trialReel: boolean, trialGraduation?, postId?} turns Instagram Trial
//          Reels on/off for the not-yet-published Instagram posts (SLA-1949)
//          body {suggestion:'accept'|'reject', postId} answers a manual post's
//          "is this your post?" suggestion (SLA-1955, src/social/suggestions.ts)
//          body {integrationIds, settings?} sets the accounts the group goes out
//          on: ticked accounts are added in the group's mode, unticked ones
//          removed unless already posted (SLA-1956)
//   DELETE /api/social/posts?id=<group>  → delete a group (PROCESSING rows survive)
//
// Auth: Supabase access token; teams share visibility both ways — every query
// spans the owner_ids visible to the caller (own rows plus teammates' rows
// across workspace shares, see visibleOwnerIds), so a leaked group id can
// only ever touch rows inside the caller's team.

import { verifySupabaseJwt } from '../remote/auth.js';
import { corsHeaders, corsPreflight } from '../src/lib/cors.js';
import { socialStore, visibleOwnerIds, isInvitedMember, type MediaContent } from '../src/social/index.js';
import { socialConfigFromEnv } from './social.js';
import { setPostThumbnail } from '../src/social/thumbnail.js';
import { answerSuggestion } from '../src/social/suggestions.js';
import { applyToOwners, automateVisible, calendarLanes, createPost, deleteVisible, listCalendar, markManualVisible, onlyAccounts, onlyLanes, setAccountsVisible, setTrialReelVisible, visibleIntegrations, type CreatePostInput } from '../src/social/posting.js';
import type { GroupWriteResult } from '../src/social/store.js';
import { publishDateProblem } from '../src/social/publish-window.js';

function json(status: number, body: unknown, request: Request): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) } });
}

async function authenticate(request: Request) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    return await verifySupabaseJwt(token);
  } catch {
    return null;
  }
}

export async function OPTIONS(request: Request): Promise<Response> {
  return corsPreflight(request);
}

// ── calendar feed ───────────────────────────────────────────────────────────

export async function GET(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const url = new URL(request.url);
  const from = Number(url.searchParams.get('from'));
  const to = Number(url.searchParams.get('to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
    return json(400, { error: 'invalid_range' }, request);
  }

  const [owners, invited] = await Promise.all([visibleOwnerIds(claims.sub, claims.email), isInvitedMember(claims.sub, claims.email)]);
  const calendar = await listCalendar(owners, from, to);
  const lanes = url.searchParams.get('include') === 'lanes' ? { lanes: calendarLanes(claims.sub, await visibleIntegrations(owners, false), calendar) } : {};

  const applied = invited && url.searchParams.get('accounts') === 'mine';
  const picked = url.searchParams.getAll('lane').map((name) => name.trim().toLowerCase() || null);
  let feed = calendar;
  if (applied) feed = onlyAccounts(feed, new Set((await socialStore.listAllIntegrationsForOwner(claims.sub)).map((i) => i.id)));
  if (picked.length) feed = onlyLanes(feed, new Set(picked));
  return json(200, { ...feed, ...lanes, accountsFilter: { available: invited, applied } }, request);
}

// ── create ──────────────────────────────────────────────────────────────────

export async function POST(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  let body: CreatePostInput;
  try {
    body = (await request.json()) as CreatePostInput;
  } catch {
    return json(400, { error: 'invalid_json' }, request);
  }

  // A scheduled post must land after the next engine tick (SLA-1832); drafts
  // never publish and a manual post may log one already made.
  if (!body.draft && !body.manual && Number.isFinite(Number(body.publishDate))) {
    const tooSoon = publishDateProblem(Math.floor(Number(body.publishDate)), Date.now());
    if (tooSoon) return json(400, tooSoon, request);
  }

  const result = await createPost(claims.sub, () => visibleOwnerIds(claims.sub, claims.email), body);
  if (!result.ok) {
    return json(result.status, result.skipped ? { error: result.error, skipped: result.skipped } : { error: result.error }, request);
  }
  const { ok: _ok, ...payload } = result;
  return json(201, payload, request);
}

// ── reschedule / delete ─────────────────────────────────────────────────────

export async function PATCH(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const id = new URL(request.url).searchParams.get('id');
  if (!id) return json(400, { error: 'missing_id' }, request);

  let body: {
    publishDate?: number;
    /** 'QUEUE' schedules a DRAFT group; 'DRAFT' takes a queued group back
     *  to draft; 'MANUAL' marks it posted manually (the engine skips it);
     *  absent = plain reschedule. */
    state?: string;
    /** With state 'MANUAL': where the user posted it. Each link is routed to
     *  the post on its own platform (src/social/links.ts). */
    releaseUrl?: string;
    /** With state 'MANUAL': several links at once, one per platform. */
    releaseUrls?: string[];
    /** Update caption + media (drafts and queued groups only). */
    content?: string;
    media?: Array<{ type?: string; url?: string; alt?: string; thumbnail?: string }>;
    /** Mark (or unmark) the group's media for the metadata scrub. */
    stripMetadata?: boolean;
    /** Cover image URL. Published YouTube posts are updated on the platform;
     *  Instagram published posts answer 422 not_supported. */
    thumbnail?: string;
    /** Limit a thumbnail change (or a manual mark) to one post of the group. */
    postId?: string;
    /** Publish the group's Instagram Reels as Trial Reels (or back to normal). */
    trialReel?: boolean;
    /** With trialReel: SS_PERFORMANCE (default) or MANUAL. */
    trialGraduation?: string;
    /** The user's answer to postId's "is this your post?" suggestion. */
    suggestion?: string;
    /** The accounts the group goes out on (adds and removes rows). */
    integrationIds?: string[];
    /** With integrationIds: per-integration settings for added accounts (Pinterest board). */
    settings?: Record<string, Record<string, unknown>>;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json(400, { error: 'invalid_json' }, request);
  }

  const processingGuard = (result: { processing: number; mismatched?: number }, payload: Record<string, unknown>) =>
    result.processing > 0
      ? json(409, { error: 'processing', message: 'A post in this group is publishing right now — try again in a moment.' }, request)
      : result.mismatched
        ? json(500, { error: 'not_persisted', message: 'The write did not persist; the stored values differ from the request. Retry, and check the calendar before relying on it.' }, request)
        : json(200, payload, request);

  // Group mutations span every visible owner: group ids are UUIDs so at most
  // one owner matches; counts sum, and any PROCESSING hit wins as a 409.
  const owners = await visibleOwnerIds(claims.sub, claims.email);
  const applyToVisible = <K extends string>(key: K, fn: (ownerId: string) => Promise<{ processing: number } & Partial<Pick<GroupWriteResult, 'mismatched' | 'publishDates'>> & Record<K, number>>) =>
    applyToOwners(owners, key, fn);

  if (typeof body.thumbnail === 'string' && typeof body.content !== 'string' && !Array.isArray(body.media)) {
    const outcome = await setPostThumbnail(
      socialConfigFromEnv(),
      owners,
      typeof body.postId === 'string' && body.postId ? { postId: body.postId } : { groupId: id },
      body.thumbnail,
    );
    if (!outcome.ok) return json(400, { error: outcome.error, message: outcome.message }, request);
    const { results } = outcome;
    const has = (s: string) => results.some((r) => r.status === s);
    if (!results.length) return json(404, { error: 'not_found' }, request);
    if (has('processing')) return json(409, { error: 'processing', results }, request);
    if (!has('updated') && !has('saved')) {
      return json(has('unsupported') ? 422 : 502, { error: has('unsupported') ? 'not_supported' : 'thumbnail_failed', results }, request);
    }
    return json(200, { results }, request);
  }

  // Trial Reel toggle (Instagram rows only; eligibility re-checked per account).
  if (typeof body.trialReel === 'boolean') {
    const postId = typeof body.postId === 'string' && body.postId ? body.postId : undefined;
    const result = await setTrialReelVisible(owners, postId ? { postId } : { groupId: id }, body.trialReel, body.trialGraduation);
    if (!result.ok) return json(result.error === 'not_found' ? 404 : 400, { error: result.error }, request);
    const { ok: _ok, ...payload } = result;
    if (!payload.updated.length && payload.processing > 0) return processingGuard({ processing: payload.processing }, payload);
    return json(200, payload, request);
  }

  // "Is this your post?" — yes links the suggested post, no rules it out.
  if (body.suggestion === 'accept' || body.suggestion === 'reject') {
    if (typeof body.postId !== 'string' || !body.postId) return json(400, { error: 'missing_post_id' }, request);
    const result = await answerSuggestion(owners, body.postId, body.suggestion === 'accept');
    if (!result.ok) {
      const message = result.error === 'taken' ? 'That post is already linked to another post on the calendar.' : 'There is nothing to confirm on this post any more.';
      return json(result.error === 'taken' ? 409 : 404, { error: result.error, message }, request);
    }
    const { ok: _ok, ...payload } = result;
    return json(200, payload, request);
  }

  // The accounts it goes out on: new ones join in the group's mode.
  if (Array.isArray(body.integrationIds)) {
    const settings = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings) ? body.settings : {};
    const result = await setAccountsVisible(owners, id, body.integrationIds, settings, (date) => publishDateProblem(date, Date.now()));
    if (!result.ok) {
      const { ok: _ok, status, ...payload } = result;
      return json(status, payload, request);
    }
    const { ok: _ok, ...payload } = result;
    return json(200, payload, request);
  }

  // Posted manually: the engine skips these rows from now on.
  if (body.state === 'MANUAL') {
    const urls = [body.releaseUrl, ...(Array.isArray(body.releaseUrls) ? body.releaseUrls : [])]
      .filter((u): u is string => typeof u === 'string' && Boolean(u.trim()))
      .map((u) => u.trim());
    const postId = typeof body.postId === 'string' && body.postId ? body.postId : undefined;
    const result = await markManualVisible(owners, postId ? { postId } : { groupId: id }, urls);
    if (!result.ok) return json(400, { error: result.error, message: result.message }, request);
    const { processing, count, linked } = result;
    if (processing === 0 && count === 0) return json(404, { error: 'not_found' }, request);
    return processingGuard({ processing }, { marked: count, linked });
  }

  // Caption + media update (drafts/queued only — the guard rejects PROCESSING).
  const hasContent = typeof body.content === 'string';
  const hasMedia = Array.isArray(body.media);
  if (hasContent || hasMedia) {
    const media: MediaContent[] = hasMedia
      ? body.media!.filter((m) => m?.url && typeof m.url === 'string' && /^https?:\/\//i.test(m.url)).map((m) => ({
          type: m.type === 'video' ? ('video' as const) : ('image' as const),
          url: m.url!,
          ...(m.alt ? { alt: m.alt } : {}),
          ...(m.thumbnail ? { thumbnail: m.thumbnail } : {}),
        }))
      : [];
    const { processing, count } = await applyToVisible('updated', (ownerId) =>
      socialStore.updateGroupContent(ownerId, id, hasContent ? body.content!.trim() : '', media),
    );
    return processingGuard({ processing }, { updated: count });
  }

  // Back to draft (QUEUE/ERROR → DRAFT): the engine stops considering it.
  if (body.state === 'DRAFT') {
    const { processing, count, mismatched } = await applyToVisible('drafted', (ownerId) => socialStore.unscheduleGroup(ownerId, id));
    if (processing === 0 && count === 0 && !mismatched) return json(404, { error: 'not_found' }, request);
    return processingGuard({ processing, mismatched }, { drafted: count });
  }

  // Schedule a draft (DRAFT → QUEUE — or SCRUB when the media still carries
  // scrub marks) with a date. A group with no draft rows is a manual one
  // going back to the auto-poster (SLA-1956): its unposted posts are queued.
  if (body.state === 'QUEUE') {
    const publishDate = Math.floor(Number(body.publishDate));
    if (!Number.isFinite(publishDate)) return json(400, { error: 'invalid_publish_date' }, request);
    const tooSoon = publishDateProblem(publishDate, Date.now());
    if (tooSoon) return json(400, tooSoon, request);
    const { processing, count, mismatched } = await applyToVisible('scheduled', (ownerId) =>
      socialStore.scheduleGroup(ownerId, id, publishDate, body.stripMetadata ? 'SCRUB' : 'QUEUE'),
    );
    if (processing > 0 || count > 0 || mismatched > 0) return processingGuard({ processing, mismatched }, { scheduled: count, publishDate });
    const automated = await automateVisible(owners, id, publishDate, Boolean(body.stripMetadata));
    if (!automated.ok) {
      // Nothing manual either: answer as before (nothing scheduled).
      if (automated.error !== 'invalid_for_provider') return json(200, { scheduled: 0, publishDate }, request);
      const { ok: _ok, status, ...payload } = automated;
      return json(status, payload, request);
    }
    return processingGuard(automated, { scheduled: automated.automated, publishDate, skipped: automated.skipped });
  }

  // Plain reschedule (the calendar drag). Never into the past: a queued post
  // moved there publishes on the next engine tick (SLA-1832).
  const publishDate = Math.floor(Number(body.publishDate));
  if (!Number.isFinite(publishDate)) return json(400, { error: 'invalid_publish_date' }, request);
  const tooSoon = publishDateProblem(publishDate, Date.now());
  if (tooSoon) return json(400, tooSoon, request);
  const { processing, count, mismatched } = await applyToVisible('rescheduled', (ownerId) => socialStore.rescheduleGroup(ownerId, id, publishDate));
  return processingGuard({ processing, mismatched }, { rescheduled: count });
}

export async function DELETE(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const id = new URL(request.url).searchParams.get('id');
  if (!id) return json(400, { error: 'missing_id' }, request);

  const owners = await visibleOwnerIds(claims.sub, claims.email);
  const { deleted, processing, mismatched } = await deleteVisible(owners, id);
  if (mismatched > 0 && processing === 0) {
    return json(500, { error: 'not_persisted', message: 'The delete did not persist; rows still exist.', deleted }, request);
  }
  if (processing > 0) {
    return json(409, { error: 'processing', message: 'A post in this group is publishing right now and cannot be removed.', deleted }, request);
  }
  return json(200, { deleted }, request);
}
