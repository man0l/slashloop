// "Is this your post?" (SLA-1955) — a post the user makes by hand rarely
// matches its MANUAL row for sure: the caption is retyped in the app and the
// post goes out hours (or a day) off the planned time, so the manual lookup's
// caption-prefix and time-only rules (manual-lookup.ts) both miss it. Instead
// of guessing, the discovery run (discovery.ts) files the account's most
// likely post on the row as a suggestion; the calendar asks the user and one
// tap links it (answerSuggestion) — or rules that post out for this row.
//
// Scoring, per (pending MANUAL row, free post of the account published within
// SUGGEST_WINDOW of the planned time):
//   words  — Dice overlap of the caption's (or YouTube title's) words
//   time   — closeness to the planned time
//   sibling— another platform's post of the same group (published, or its own
//            suggestion) went out within SIBLING_GAP: the user cross-posts by
//            hand in one sitting
//   alone  — the only free post within a day of the planned time
// Pairs scoring MIN_SCORE or more are assigned best first, one post per row
// and one row per post, so two planned posts never point at the same reel.

import * as store from './store.js';
import { captionKey, LOOKUP_WINDOW, type HeldIds } from './manual-lookup.js';
import type { RecentPost, SocialPostRow } from './types.js';

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Posts published this far either side of the planned time are candidates. */
export const SUGGEST_WINDOW = 4 * DAY;
/** MANUAL rows planned up to this far ahead get suggestions (posted early). */
export const SUGGEST_AHEAD = 7 * DAY;
const SIBLING_GAP = HOUR;
export const MIN_SCORE = 0.3;
/** Rejected ids kept per row. */
const REJECTED_MAX = 50;

const STOP_WORDS = new Set(
  'a an and are as at be but by for from has have i in is it its me my of on or our so that the this to was we were what when with you your'.split(' '),
);

export interface Suggestion {
  releaseId: string;
  url: string;
  publishedAt: number;
  text: string;
}

export interface SuggestionState {
  candidate: Suggestion | null;
  rejected: string[];
}

export function parseSuggestion(raw: string | null | undefined): SuggestionState {
  if (!raw) return { candidate: null, rejected: [] };
  try {
    const v = JSON.parse(raw) as Partial<SuggestionState>;
    const c = v?.candidate;
    const candidate =
      c && typeof c.releaseId === 'string' && typeof c.url === 'string' && typeof c.publishedAt === 'number'
        ? { releaseId: c.releaseId, url: c.url, publishedAt: c.publishedAt, text: typeof c.text === 'string' ? c.text : '' }
        : null;
    return { candidate, rejected: Array.isArray(v?.rejected) ? v.rejected.filter((id): id is string => typeof id === 'string') : [] };
  } catch {
    return { candidate: null, rejected: [] };
  }
}

function serialize(state: SuggestionState): string | null {
  return state.candidate || state.rejected.length ? JSON.stringify(state) : null;
}

function words(text: string): Set<string> {
  return new Set(captionKey(text).split(' ').filter((w) => w.length > 1 && !STOP_WORDS.has(w)));
}

/** Dice coefficient of two word sets (0–1). */
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return (2 * shared) / (a.size + b.size);
}

export interface PickInput {
  pending: SocialPostRow[];
  recent: RecentPost[];
  ids: HeldIds;
  /** group id → publish times of the group's posts on other accounts. */
  siblings: Map<string, number[]>;
}

/** Best candidate per pending row (null = nothing likely enough). */
export function pickSuggestions({ pending, recent, ids, siblings }: PickInput): Map<string, RecentPost | null> {
  const pairs: Array<{ row: string; post: RecentPost; score: number }> = [];
  const free = recent.filter((p) => !ids.held.has(p.id));
  for (const row of pending) {
    const rejected = new Set(parseSuggestion(row.suggestion).rejected);
    const want = words(row.content ?? '');
    const pool = free.filter((p) => !rejected.has(p.id) && Math.abs(p.publishedAt - row.publish_date) <= SUGGEST_WINDOW);
    const nearDay = pool.filter((p) => Math.abs(p.publishedAt - row.publish_date) <= DAY);
    const sibling = siblings.get(row.group_id) ?? [];
    for (const post of pool) {
      const text = Math.max(overlap(want, words(post.text)), post.title ? overlap(want, words(post.title)) : 0);
      const time = 1 - Math.abs(post.publishedAt - row.publish_date) / SUGGEST_WINDOW;
      const crossPosted = sibling.some((t) => Math.abs(t - post.publishedAt) <= SIBLING_GAP) ? 1 : 0;
      const alone = nearDay.length === 1 && nearDay[0] === post ? 1 : 0;
      const score = 0.6 * text + 0.25 * time + 0.4 * crossPosted + 0.15 * alone;
      if (score >= MIN_SCORE) pairs.push({ row: row.id, post, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const out = new Map<string, RecentPost | null>(pending.map((r) => [r.id, null]));
  const used = new Set<string>();
  for (const { row, post } of pairs) {
    if (out.get(row) || used.has(post.id)) continue;
    out.set(row, post);
    used.add(post.id);
  }
  return out;
}

/** Publish times of each group's posts on other accounts: published ones,
 *  and still-manual ones by their own suggestion. */
function siblingTimes(rows: SocialPostRow[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const at = r.state === 'PUBLISHED' ? r.published_at : r.state === 'MANUAL' ? parseSuggestion(r.suggestion).candidate?.publishedAt : null;
    if (typeof at !== 'number') continue;
    out.set(r.group_id, [...(out.get(r.group_id) ?? []), at]);
  }
  return out;
}

/** Refresh the suggestions of an account's pending MANUAL rows from a fresh
 *  listing. Rows the user already gave a link to are left alone (the lookup
 *  matches those by the link). Returns how many rows now carry a candidate. */
export async function refreshSuggestions(integrationId: string, recent: RecentPost[], ids: HeldIds, now: number): Promise<number> {
  const pending = (await store.pendingManualPosts(integrationId, now - LOOKUP_WINDOW, now + SUGGEST_AHEAD)).filter((r) => !r.release_url);
  if (!pending.length) return 0;
  const siblings = siblingTimes(await store.groupSiblings([...new Set(pending.map((r) => r.group_id))], integrationId));
  const picks = pickSuggestions({ pending, recent, ids, siblings });
  const updates: Array<{ id: string; suggestion: string | null }> = [];
  let suggested = 0;
  for (const row of pending) {
    const before = parseSuggestion(row.suggestion);
    const post = picks.get(row.id);
    const candidate = post ? { releaseId: post.id, url: post.permalink, publishedAt: post.publishedAt, text: (post.title || post.text).slice(0, 200) } : null;
    if (candidate) suggested++;
    const next = serialize({ candidate, rejected: before.rejected });
    if (next !== (row.suggestion ?? null)) updates.push({ id: row.id, suggestion: next });
  }
  await store.saveSuggestions(updates);
  return suggested;
}

export type AnswerResult =
  | { ok: true; accepted: boolean; postId: string; releaseUrl: string | null }
  | { ok: false; error: 'not_found' | 'no_suggestion' | 'taken' };

/**
 * The user's answer to a row's suggestion. Yes: the row takes the post — it
 * turns PUBLISHED with the post's id and permalink (or, when discovery already
 * imported the post, the imported row joins this row's group in its place, its
 * metrics history kept; `postId` is then the imported row's id). No: the post
 * is never suggested for this row again; the next discovery run may suggest
 * another.
 */
export async function answerSuggestion(owners: string[], postId: string, accept: boolean, now = Math.floor(Date.now() / 1000)): Promise<AnswerResult> {
  const row = (await Promise.all(owners.map((ownerId) => store.listGroupRows(ownerId, { postId })))).flat()[0];
  if (!row) return { ok: false, error: 'not_found' };
  const state = parseSuggestion(row.suggestion);
  if (row.state !== 'MANUAL' || row.release_id || !state.candidate) return { ok: false, error: 'no_suggestion' };
  const candidate = state.candidate;

  if (!accept) {
    const rejected = [...state.rejected.filter((id) => id !== candidate.releaseId), candidate.releaseId].slice(-REJECTED_MAX);
    await store.saveSuggestions([{ id: row.id, suggestion: serialize({ candidate: null, rejected }) }]);
    return { ok: true, accepted: false, postId: row.id, releaseUrl: null };
  }

  const ids = await store.takenReleaseIds(row.integration_id, [candidate.releaseId]);
  if (ids.held.has(candidate.releaseId)) {
    // Another row took it meanwhile (engine publish, lookup, another answer).
    await store.saveSuggestions([{ id: row.id, suggestion: serialize({ candidate: null, rejected: state.rejected }) }]);
    return { ok: false, error: 'taken' };
  }
  const imported = ids.discovered.get(candidate.releaseId);
  if (imported) await store.adoptDiscovered(row.id, imported, now);
  else await store.markManualFound(row.id, candidate.releaseId, candidate.url, candidate.publishedAt, now);

  // Read back: the row may have been re-marked or deleted meanwhile.
  const linked = await store.getPost(imported ?? row.id);
  if (!linked || linked.release_id !== candidate.releaseId || linked.group_id !== row.group_id) return { ok: false, error: 'not_found' };
  return { ok: true, accepted: true, postId: linked.id, releaseUrl: linked.release_url };
}
