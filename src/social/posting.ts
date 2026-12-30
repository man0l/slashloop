// Scheduler post operations shared by the HTTP routes (api/social-posts.ts)
// and the MCP tools (src/tools/social.ts). Callers resolve the visible owner
// ids (visibleOwnerIds) and pass them in; everything here is store-level and
// free of auth, so both transports enforce the same validation and the same
// PROCESSING guards.

import { createRegistry, getProvider } from './registry.js';
import * as socialStore from './store.js';
import type { GroupWriteResult } from './store.js';
import { laneAndPrimary, parseStoredTags } from './rotation.js';
import { expandShortLink, routeLinks, type LinkRouteError } from './links.js';
import { TRIAL_GRADUATIONS, trialGraduation, trialReelProblem, wantsTrialReel, type TrialGraduation } from './trial-reels.js';
import { parseSuggestion } from './suggestions.js';
import { METRIC_KEYS } from './types.js';
import type { MediaContent, MetricKey, ProviderId, SocialIntegrationRow, SocialPostRow } from './types.js';

// ── calendar grouping ───────────────────────────────────────────────────────

export interface CalendarGroup {
  groupId: string;
  publishDate: number;
  content: string;
  media: MediaContent[];
  /** Aggregate state for chip coloring: any PROCESSING wins, then ERROR,
   *  then queued-until, then fully PUBLISHED; DRAFT groups report 'draft' and
   *  all-MANUAL groups (the user posts them by hand) 'posted_manually'. */
  state: 'queued' | 'processing' | 'published' | 'error' | 'draft' | 'scrubbing' | 'posted_manually';
  /** Found on the account, posted outside Slashloop (src/social/discovery.ts). */
  discovered?: true;
  posts: Array<{
    id: string;
    provider: ProviderId;
    /** The connected account this row publishes to. */
    account: { id: string; name: string | null; profile: string | null; picture: string | null; lane: string | null };
    state: string;
    releaseUrl: string | null;
    error: string | null;
    needsReconnect?: boolean;
    /** Instagram: goes out (or went out) as a Trial Reel — non-followers first. */
    trialReel?: true;
    /** The platform confirmed the post deleted (the row stays until the user deletes it). */
    deleted?: true;
    deletedAt?: number;
    /** MANUAL posts the user plans to post by hand and hasn't yet: no link,
     *  no platform id, never marked posted (SLA-2003). The phone app lists
     *  these under "To post" instead of "Posted". */
    unposted?: true;
    /** MANUAL posts without a link: the account's post that is most likely
     *  this one — the user confirms or rejects it (suggestions.ts). */
    suggestion?: { url: string; publishedAt: number; text: string };
    /** Published posts only, once synced (src/social/metrics.ts). */
    metrics?: Record<MetricKey, number | null> & {
      syncedAt: number;
      /** YouTube Analytics retention; null until the channel is connected with yt-analytics.readonly. */
      engagedViews?: number | null;
      avgViewPercentage?: number | null;
      avgViewDurationSecs?: number | null;
      /** engagedViews / views as 0-1 — Studio's "stayed to watch". */
      stayedToWatch?: number | null;
      retentionCurve?: number[] | null;
    };
  }>;
}

export function groupRows(rows: SocialPostRow[]): CalendarGroup[] {
  const byGroup = new Map<string, CalendarGroup>();
  for (const row of rows) {
    const groupId = row.group_id;
    let group = byGroup.get(groupId);
    if (!group) {
      group = {
        groupId,
        publishDate: row.publish_date,
        content: row.content ?? '',
        media: safeMedia(row.media),
        state: 'queued',
        ...(socialStore.isDiscovered(row.settings) ? { discovered: true as const } : {}),
        posts: [],
      };
      byGroup.set(groupId, group);
    } else {
      adoptThumbnails(group.media, safeMedia(row.media));
    }
    group.posts.push({
      id: row.id,
      provider: row.provider as ProviderId,
      account: {
        id: row.integration_id,
        name: row.account_name ?? null,
        profile: row.account_profile ?? null,
        picture: row.account_picture ?? null,
        lane: laneAndPrimary(parseStoredTags(row.account_tags)).lane,
      },
      state: row.state,
      releaseUrl: row.release_url ?? null,
      error: row.error ?? null,
      ...(row.provider === 'instagram' && wantsTrialReel(safeSettings(row.settings)) ? { trialReel: true as const } : {}),
      ...(row.deleted_at ? { deleted: true as const, deletedAt: row.deleted_at } : {}),
      ...(isUnpostedManual(row) ? { unposted: true as const } : {}),
      ...suggestionOf(row),
      ...(row.metrics_synced_at
        ? {
            metrics: {
              ...(Object.fromEntries(METRIC_KEYS.map((k) => [k, row[k] ?? null])) as Record<MetricKey, number | null>),
              syncedAt: row.metrics_synced_at,
              ...(row.stayed_to_watch != null || row.engaged_views != null
                ? {
                    engagedViews: row.engaged_views ?? null,
                    avgViewPercentage: row.avg_view_pct ?? null,
                    avgViewDurationSecs: row.avg_view_secs ?? null,
                    stayedToWatch: row.stayed_to_watch ?? null,
                    retentionCurve: parseCurve(row.retention_curve),
                  }
                : {}),
            },
          }
        : {}),
    });
  }

  for (const group of byGroup.values()) group.state = groupState(group.posts);
  return [...byGroup.values()];
}

/** Aggregate state of a group's posts (see CalendarGroup.state). */
function groupState(posts: CalendarGroup['posts']): CalendarGroup['state'] {
  if (posts.every((p) => p.state === 'DRAFT')) return 'draft';
  if (posts.every((p) => p.state === 'SCRUB')) return 'scrubbing';
  if (posts.every((p) => p.state === 'MANUAL')) return 'posted_manually';
  if (posts.some((p) => p.state === 'PROCESSING')) return 'processing';
  if (posts.some((p) => p.state === 'ERROR')) return 'error';
  // A group posted partly by the engine, partly by hand, is out everywhere.
  if (posts.every((p) => p.state === 'PUBLISHED' || p.state === 'MANUAL')) return 'published';
  return 'queued';
}

/** Planned by hand, not posted yet: a "Mark posted" sets published_at even
 *  without a link (store.markGroupManual), the lookup sets release_id. */
export function isUnpostedManual(row: Pick<SocialPostRow, 'state' | 'release_id' | 'release_url' | 'published_at'>): boolean {
  return row.state === 'MANUAL' && !row.release_id && !row.release_url && row.published_at == null;
}

function suggestionOf(row: SocialPostRow): { suggestion?: { url: string; publishedAt: number; text: string } } {
  if (row.state !== 'MANUAL' || row.release_url || row.release_id) return {};
  const candidate = parseSuggestion(row.suggestion).candidate;
  return candidate ? { suggestion: { url: candidate.url, publishedAt: candidate.publishedAt, text: candidate.text } } : {};
}

/** The group shows one media list (the first row's); a thumbnail set on only
 *  one platform's row (a published YouTube cover) must still be echoed. */
function adoptThumbnails(shown: MediaContent[], other: MediaContent[]): void {
  shown.forEach((m, i) => {
    const o = other[i];
    if (!m.thumbnail && o?.thumbnail && o.url === m.url) m.thumbnail = o.thumbnail;
  });
}

function safeSettings(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function safeMedia(raw: unknown): MediaContent[] {
  try {
    const parsed = typeof raw === 'string' ? (JSON.parse(raw) as MediaContent[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function listCalendar(owners: string[], from: number, to: number): Promise<{ groups: CalendarGroup[]; drafts: CalendarGroup[] }> {
  const [rows, drafts] = await Promise.all([
    Promise.all(owners.map((ownerId) => socialStore.listPostsInRange(ownerId, from, to))),
    Promise.all(owners.map((ownerId) => socialStore.listDrafts(ownerId))),
  ]);
  return { groups: groupRows(rows.flat()), drafts: groupRows(drafts.flat()) };
}

type Calendar = { groups: CalendarGroup[]; drafts: CalendarGroup[] };

/** Narrow a calendar post by post: other posts drop out of their group,
 *  groups left empty disappear, and each group's state is recomputed from the
 *  posts it keeps. */
function onlyPosts<T extends Calendar>(calendar: T, keep: (post: CalendarGroup['posts'][number]) => boolean): T {
  const narrow = (groups: CalendarGroup[]) =>
    groups.flatMap((g) => {
      const posts = g.posts.filter(keep);
      return posts.length ? [{ ...g, posts, state: groupState(posts) }] : [];
    });
  return { ...calendar, groups: narrow(calendar.groups), drafts: narrow(calendar.drafts) };
}

/** Only the posts on the given connected accounts (SLA-2003: an invited
 *  account sees only the accounts it connected). */
export function onlyAccounts<T extends Calendar>(calendar: T, accountIds: ReadonlySet<string>): T {
  return onlyPosts(calendar, (p) => accountIds.has(p.account.id));
}

/** Only the posts on accounts in the given lanes, whoever connected them;
 *  null stands for the accounts without a lane. */
export function onlyLanes<T extends Calendar>(calendar: T, lanes: ReadonlySet<string | null>): T {
  return onlyPosts(calendar, (p) => lanes.has(p.account.lane));
}

export interface CalendarLane {
  /** null = the accounts without a lane. */
  lane: string | null;
  /** `mine`: the caller connected it (what ?accounts=mine keeps). */
  accounts: Array<{ id: string; provider: string; profile: string | null; name: string | null; mine: boolean }>;
}

/** The lanes a caller can pick from, by name (accounts without a lane last):
 *  the lanes of the connected accounts they see, plus those of accounts that
 *  only show through a post. An invited login doesn't see what another invited
 *  login connected, but does see the owner's posts on it. */
export function calendarLanes(userId: string, integrations: SocialIntegrationRow[], calendar: Calendar): CalendarLane[] {
  const lanes = new Map<string | null, Map<string, CalendarLane['accounts'][number]>>();
  const add = (lane: string | null, account: CalendarLane['accounts'][number]) => {
    const accounts = lanes.get(lane) ?? new Map<string, CalendarLane['accounts'][number]>();
    if (!accounts.has(account.id)) accounts.set(account.id, account);
    lanes.set(lane, accounts);
  };
  for (const i of integrations) {
    add(laneAndPrimary(parseStoredTags(i.tags)).lane, { id: i.id, provider: i.provider, profile: i.profile ?? null, name: i.name ?? null, mine: i.owner_id === userId });
  }
  for (const post of [...calendar.groups, ...calendar.drafts].flatMap((g) => g.posts)) {
    add(post.account.lane, { id: post.account.id, provider: post.provider, profile: post.account.profile, name: post.account.name, mine: false });
  }
  return [...lanes]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([lane, accounts]) => ({ lane, accounts: [...accounts.values()] }));
}

// ── integrations ────────────────────────────────────────────────────────────

/** Connected accounts across the owners, de-duplicated. `healthyOnly` drops
 *  accounts that need a reconnect (what a new post may target). */
export async function visibleIntegrations(owners: string[], healthyOnly: boolean): Promise<SocialIntegrationRow[]> {
  const seen = new Set<string>();
  const lists = await Promise.all(
    owners.map((ownerId) => (healthyOnly ? socialStore.listIntegrations(ownerId) : socialStore.listAllIntegrationsForOwner(ownerId))),
  );
  return lists.flat().filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}

// ── create ──────────────────────────────────────────────────────────────────

export interface CreatePostInput {
  integrationIds?: string[];
  content?: string;
  media?: Array<{ type?: string; url?: string; alt?: string; thumbnail?: string }>;
  /** Epoch seconds. Optional when draft: true (undated drafts carry 0). */
  publishDate?: number;
  /** Save as a draft instead of scheduling. */
  draft?: boolean;
  /** Re-capture every media item (fresh bytes, no source fingerprint). */
  stripMetadata?: boolean;
  /** The user posts it by hand: rows land as MANUAL and the engine never
   *  publishes them. Needs a publishDate; skips the platform validity checks
   *  and the scrub (nothing is uploaded) and accepts accounts that need a
   *  reconnect (no token is used). */
  manual?: boolean;
  settings?: Record<string, Record<string, unknown>>;
  /** Publish the Instagram Reel(s) of this post as Trial Reels (SLA-1949). An
   *  Instagram account that is not eligible (trial-reels.ts) is skipped with
   *  its reason; other platforms ignore it. Same as settings[id].trialReel. */
  trialReel?: boolean;
  /** SS_PERFORMANCE (default: Instagram graduates it when it performs) or MANUAL. */
  trialGraduation?: string;
}

export type CreatePostResult =
  | { ok: true; groupId: string; posts: number; publishDate: number; draft: boolean; manual: boolean; skipped: Array<{ provider: string; message: string }> }
  | { ok: false; status: 400 | 422; error: string; skipped?: Array<{ provider: string; message: string }> };

/** A Pinterest post that names no board lands on the account's default board (when one is set). */
function withDefaultBoard(integration: SocialIntegrationRow, settings: Record<string, unknown>): Record<string, unknown> {
  if (integration.provider !== 'pinterest' || !integration.default_board_id || settings.boardId) return settings;
  return { ...settings, boardId: integration.default_board_id };
}

/** An Instagram row asked to go out as a trial carries trialReel + its
 *  graduation strategy; every other row keeps its settings as given. */
function withTrialReel(integration: SocialIntegrationRow, settings: Record<string, unknown>, body: CreatePostInput): Record<string, unknown> {
  if (integration.provider !== 'instagram' || body.manual) return settings;
  if (!body.trialReel && !wantsTrialReel(settings)) return settings;
  return { ...settings, trialReel: true, trialGraduation: trialGraduation({ trialGraduation: body.trialGraduation ?? settings.trialGraduation }) };
}

/**
 * Validate and persist one submission (one row per platform). `resolveOwners`
 * is lazy so malformed bodies are rejected before any team lookup.
 * Invalid platforms are SKIPPED with their reason — the post still schedules
 * for the platforms that accept it; 422 only when nothing is schedulable.
 */
export async function createPost(
  ownerId: string,
  resolveOwners: () => Promise<string[]>,
  body: CreatePostInput,
): Promise<CreatePostResult> {
  const integrationIds = (body.integrationIds ?? []).filter((id) => typeof id === 'string' && id);
  if (!integrationIds.length) return { ok: false, status: 400, error: 'no_integrations' };
  if (typeof body.content !== 'string' || !body.content.trim()) return { ok: false, status: 400, error: 'missing_content' };
  const asDraft = Boolean(body.draft);
  const manual = Boolean(body.manual);
  if (manual && asDraft) return { ok: false, status: 400, error: 'manual_needs_publish_date' };
  const publishDate = asDraft && !Number.isFinite(Number(body.publishDate)) ? 0 : Math.floor(Number(body.publishDate));
  if (!Number.isFinite(publishDate)) return { ok: false, status: 400, error: 'invalid_publish_date' };

  const stripMetadata = Boolean(body.stripMetadata) && !manual;
  const media: MediaContent[] = [];
  for (const item of body.media ?? []) {
    if (!item?.url || typeof item.url !== 'string') continue;
    if (!/^https?:\/\//i.test(item.url)) return { ok: false, status: 400, error: 'media_urls_must_be_absolute' };
    media.push({
      type: item.type === 'video' ? 'video' : 'image',
      url: item.url,
      ...(item.alt ? { alt: item.alt } : {}),
      ...(item.thumbnail ? { thumbnail: item.thumbnail } : {}),
      // Recreated decks are already fresh — a scrub mark would waste a pass.
      ...(stripMetadata ? { scrub: true } : {}),
    });
  }

  const integrations = await visibleIntegrations(await resolveOwners(), !manual);
  const selected = integrations.filter((i) => integrationIds.includes(i.id));
  if (!selected.length) return { ok: false, status: 400, error: 'no_valid_integrations' };

  const registry = createRegistry({});
  const settingsByIntegration = body.settings ?? {};
  const settingsFor = (integration: SocialIntegrationRow) =>
    withTrialReel(integration, withDefaultBoard(integration, settingsByIntegration[integration.id] ?? {}), body);
  const valid: typeof selected = [];
  const skipped: Array<{ provider: string; message: string }> = [];
  for (const integration of selected) {
    const settings = settingsFor(integration);
    let validity = manual ? true : getProvider(registry, integration.provider).checkValidity({ message: body.content, settings, media });
    if (validity === true && integration.provider === 'instagram' && wantsTrialReel(settings)) validity = trialReelProblem(integration, media) ?? true;
    if (validity === true) valid.push(integration);
    else skipped.push({ provider: integration.provider, message: validity });
  }
  if (!valid.length) return { ok: false, status: 422, error: 'invalid_for_provider', skipped };

  const groupId = crypto.randomUUID();
  await socialStore.createPostGroup(
    valid.map((integration) => ({
      id: crypto.randomUUID(),
      groupId,
      ownerId,
      integration,
      publishDate,
      content: body.content!.trim(),
      settings: settingsFor(integration),
      media,
      state: asDraft ? ('DRAFT' as const) : manual ? ('MANUAL' as const) : media.some((m) => m.scrub) ? ('SCRUB' as const) : ('QUEUE' as const),
    })),
  );

  if (manual) await socialStore.discoverSoon(valid.map((integration) => integration.id));
  return { ok: true, groupId, posts: valid.length, publishDate, draft: asDraft, manual, skipped };
}

// ── reschedule / delete ─────────────────────────────────────────────────────

/** Run a group mutation across every visible owner: group ids are UUIDs so at
 *  most one owner matches; counts sum, and any PROCESSING hit is reported. */
export async function applyToOwners<K extends string>(
  owners: string[],
  key: K,
  fn: (ownerId: string) => Promise<{ processing: number } & Partial<Pick<GroupWriteResult, 'mismatched' | 'publishDates'>> & Record<K, number>>,
): Promise<{ processing: number; count: number; mismatched: number; publishDates: number[] }> {
  let processing = 0;
  let count = 0;
  let mismatched = 0;
  const publishDates = new Set<number>();
  for (const ownerId of owners) {
    const next = await fn(ownerId);
    processing += next.processing;
    count += next[key] ?? 0;
    mismatched += next.mismatched ?? 0;
    for (const d of next.publishDates ?? []) publishDates.add(d);
  }
  return { processing, count, mismatched, publishDates: [...publishDates].sort((a, b) => a - b) };
}

export function rescheduleVisible(owners: string[], groupId: string, publishDate: number) {
  return applyToOwners(owners, 'rescheduled', (ownerId) => socialStore.rescheduleGroup(ownerId, groupId, publishDate));
}

/** DRAFT → QUEUE (or SCRUB) with a date. */
export function scheduleVisible(owners: string[], groupId: string, publishDate: number, target: 'QUEUE' | 'SCRUB' = 'QUEUE') {
  return applyToOwners(owners, 'scheduled', (ownerId) => socialStore.scheduleGroup(ownerId, groupId, publishDate, target));
}

export type MarkManualResult =
  | { ok: true; processing: number; count: number; linked: Array<{ postId: string; provider: ProviderId; releaseUrl: string }> }
  | ({ ok: false } & LinkRouteError);

/** Mark a group (or one post) as posted by hand: the engine skips it. Each
 *  link lands only on the post of its own platform (an Instagram link is
 *  never the Threads post's link); a link no markable post can take is
 *  rejected before anything is written. */
export async function markManualVisible(owners: string[], target: { groupId?: string; postId?: string }, urls: string[]): Promise<MarkManualResult> {
  let links = new Map<string, string>();
  const providerOf = new Map<string, ProviderId>();
  if (urls.length) {
    const markable = (await Promise.all(owners.map((ownerId) => socialStore.listGroupRows(ownerId, target))))
      .flat()
      .filter((row) => socialStore.MANUAL_SOURCES.includes(row.state));
    for (const row of markable) providerOf.set(row.id, row.provider);
    const routed = routeLinks(markable, await Promise.all(urls.map(expandShortLink)));
    if (!routed.ok) return routed;
    links = routed.links;
  }
  const { processing, count } = await applyToOwners(owners, 'marked', (ownerId) => socialStore.markGroupManual(ownerId, target, links));
  if (count > 0) {
    const rows = (await Promise.all(owners.map((ownerId) => socialStore.listGroupRows(ownerId, target)))).flat();
    await socialStore.discoverSoon([...new Set(rows.filter((row) => row.state === 'MANUAL' && !row.release_url).map((row) => row.integration_id))]);
  }
  const linked = processing > 0 || count === 0 ? [] : [...links].map(([postId, releaseUrl]) => ({ postId, provider: providerOf.get(postId)!, releaseUrl }));
  return { ok: true, processing, count, linked };
}

// ── manual → auto, and the group's accounts (SLA-1956) ──────────────────────


/** Rows an account change may delete: nothing that went out or is going out. */
function removable(row: SocialPostRow): boolean {
  return ['QUEUE', 'ERROR', 'DRAFT', 'SCRUB'].includes(row.state) || isUnpostedManual(row);
}

type Skipped = Array<{ provider: string; message: string }>;

/** Why the auto-poster cannot publish this on `integration` (undefined = it
 *  can; a missing integration is one that needs a reconnect). Same checks as
 *  a new scheduled post: a usable token and the platform rules. */
function autoPostProblem(integration: SocialIntegrationRow | undefined, settings: Record<string, unknown>, content: string, media: MediaContent[]): string | undefined {
  if (!integration) return 'the account needs a reconnect';
  const validity = getProvider(createRegistry({}), integration.provider).checkValidity({ message: content, settings, media });
  if (validity !== true) return validity;
  if (integration.provider === 'instagram' && wantsTrialReel(settings)) return trialReelProblem(integration, media) ?? undefined;
  return undefined;
}

export type AutomateResult =
  | { ok: true; automated: number; processing: number; mismatched: number; publishDate: number; skipped: Skipped }
  | { ok: false; status: 404 | 422; error: 'not_found' | 'nothing_to_automate' | 'invalid_for_provider'; skipped?: Skipped };

/**
 * Manual → auto: the group's MANUAL posts the user has not posted yet go back
 * to the auto-poster at `publishDate` (QUEUE, or SCRUB with stripMetadata).
 * Each is checked like a new scheduled post — an account that needs a
 * reconnect or a platform that refuses the media is skipped with its reason
 * and stays manual; 422 when none can go. Linked (already posted) rows stay.
 * The caller enforces the publish window.
 */
export async function automateVisible(owners: string[], groupId: string, publishDate: number, stripMetadata = false): Promise<AutomateResult> {
  const rows = (await Promise.all(owners.map((ownerId) => socialStore.listGroupRows(ownerId, { groupId })))).flat();
  if (!rows.length) return { ok: false, status: 404, error: 'not_found' };
  const candidates = rows.filter(isUnpostedManual);
  if (!candidates.length) return { ok: false, status: 422, error: 'nothing_to_automate' };

  const healthy = new Map((await visibleIntegrations(owners, true)).map((i) => [i.id, i]));
  const valid: SocialPostRow[] = [];
  const skipped: Skipped = [];
  for (const row of candidates) {
    const problem = autoPostProblem(healthy.get(row.integration_id), safeSettings(row.settings), row.content ?? '', safeMedia(row.media));
    if (problem) skipped.push({ provider: row.provider, message: problem });
    else valid.push(row);
  }
  if (!valid.length) return { ok: false, status: 422, error: 'invalid_for_provider', skipped };

  const target = stripMetadata ? 'SCRUB' : 'QUEUE';
  const { processing, count, mismatched } = await applyToOwners(owners, 'automated', (ownerId) =>
    socialStore.automateGroup(ownerId, groupId, valid.filter((row) => row.owner_id === ownerId).map((row) => row.id), publishDate, target),
  );
  return { ok: true, automated: count, processing, mismatched, publishDate, skipped };
}

export type SetAccountsResult =
  | { ok: true; added: Array<{ postId: string; integrationId: string; provider: ProviderId }>; removed: number; skipped: Skipped; processing: number }
  | { ok: false; status: 400 | 404 | 409 | 422; error: string; message?: string; skipped?: Skipped };

/**
 * Set the accounts a group goes out on. Newly ticked accounts get a row
 * cloned from the group (caption, media, time) in the group's own mode: a
 * draft stays a draft, a manual post stays manual, anything else is queued
 * for the auto-poster (and checked like a new post — a refused account is
 * skipped with its reason). Unticked accounts lose their row unless it
 * already went out (published, publishing, or posted by hand with a link):
 * those are refused with 409 `posted`. `settings` is per integration id, as
 * on create (a Pinterest board). `publishWindowProblem` vets the group's time
 * when the new rows would auto-post (publish-window.ts; the caller owns the clock).
 */
export async function setAccountsVisible(
  owners: string[],
  groupId: string,
  integrationIds: string[],
  settings: Record<string, Record<string, unknown>> = {},
  publishWindowProblem?: (publishDate: number) => { error: string; message: string } | null,
): Promise<SetAccountsResult> {
  const wanted = [...new Set(integrationIds.filter((id) => typeof id === 'string' && id))];
  if (!wanted.length) return { ok: false, status: 400, error: 'no_integrations', message: 'Keep at least one account — or delete the post.' };
  const rows = (await Promise.all(owners.map((ownerId) => socialStore.listGroupRows(ownerId, { groupId })))).flat();
  if (!rows.length) return { ok: false, status: 404, error: 'not_found' };
  if (rows.some((row) => row.state === 'PROCESSING')) return { ok: false, status: 409, error: 'processing', message: 'A post in this group is publishing right now — try again in a moment.' };

  const dropping = rows.filter((row) => !wanted.includes(row.integration_id));
  const stuck = dropping.filter((row) => !removable(row));
  if (stuck.length) {
    return { ok: false, status: 409, error: 'posted', message: `Already posted on ${[...new Set(stuck.map((row) => row.provider))].join(', ')} — that account stays on the post.` };
  }

  const have = new Set(rows.map((row) => row.integration_id));
  const adding = wanted.filter((id) => !have.has(id));
  const added: Array<{ postId: string; integrationId: string; provider: ProviderId }> = [];
  const skipped: Skipped = [];
  if (adding.length) {
    // The group's mode, read off the rows that have not gone out.
    const open = rows.filter(removable);
    if (!open.length) return { ok: false, status: 409, error: 'published', message: 'This post already went out — create a new post for another account.' };
    const template = open[0]!;
    const state: 'DRAFT' | 'MANUAL' | 'SCRUB' | 'QUEUE' = open.every((row) => row.state === 'DRAFT')
      ? 'DRAFT'
      : open.every((row) => row.state === 'MANUAL')
        ? 'MANUAL'
        : open.some((row) => row.state === 'SCRUB')
          ? 'SCRUB'
          : 'QUEUE';
    const media = safeMedia((open.find((row) => row.state === state) ?? template).media);
    const content = template.content ?? '';
    const publishDate = Number(template.publish_date);
    if (state === 'QUEUE' || state === 'SCRUB') {
      const tooSoon = publishWindowProblem?.(publishDate);
      if (tooSoon) return { ok: false, status: 400, ...tooSoon };
    }

    const manual = state === 'MANUAL';
    const integrations = new Map((await visibleIntegrations(owners, !manual)).map((i) => [i.id, i]));
    const valid: SocialIntegrationRow[] = [];
    for (const id of adding) {
      const integration = integrations.get(id);
      const own = integration ? withDefaultBoard(integration, settings[id] ?? {}) : {};
      const problem = manual ? (integration ? undefined : 'account not found') : autoPostProblem(integration, own, content, media);
      if (problem) skipped.push({ provider: integration?.provider ?? id, message: problem });
      else valid.push(integration!);
    }
    if (!valid.length) return { ok: false, status: 422, error: 'invalid_for_provider', skipped };

    const inputs = valid.map((integration) => ({
      id: crypto.randomUUID(),
      groupId,
      ownerId: template.owner_id,
      integration,
      publishDate,
      content,
      settings: withDefaultBoard(integration, settings[integration.id] ?? {}),
      media,
      state,
    }));
    await socialStore.createPostGroup(inputs);
    for (const input of inputs) added.push({ postId: input.id, integrationId: input.integration.id, provider: input.integration.provider });
    if (manual) await socialStore.discoverSoon(valid.map((integration) => integration.id));
  }

  // Added before removed, so the group never goes empty in between.
  const { processing, count } = await applyToOwners(owners, 'removed', (ownerId) =>
    socialStore.removeGroupPosts(ownerId, groupId, dropping.filter((row) => row.owner_id === ownerId).map((row) => row.id)),
  );
  return { ok: true, added, removed: count, skipped, processing };
}

// ── trial reels ─────────────────────────────────────────────────────────────

export type TrialReelResult =
  | { ok: true; updated: Array<{ postId: string; profile: string | null }>; skipped: Array<{ postId: string; profile: string | null; message: string }>; processing: number }
  | { ok: false; error: 'not_found' | 'no_instagram_posts' | 'invalid_graduation' };

/**
 * Turn the Trial Reel flag on (or off) for the Instagram posts of a group
 * that have not gone out yet. Turning it on re-checks each account's
 * eligibility; an ineligible account's post is left as a normal Reel and
 * reported in `skipped`. Other platforms in the group are untouched.
 */
export async function setTrialReelVisible(
  owners: string[],
  target: { groupId?: string; postId?: string },
  enabled: boolean,
  graduation?: string,
): Promise<TrialReelResult> {
  if (graduation !== undefined && !(TRIAL_GRADUATIONS as readonly string[]).includes(graduation.toUpperCase())) {
    return { ok: false, error: 'invalid_graduation' };
  }
  const rows = (await Promise.all(owners.map((ownerId) => socialStore.listGroupRows(ownerId, target)))).flat();
  if (!rows.length) return { ok: false, error: 'not_found' };
  const instagram = rows.filter((r) => r.provider === 'instagram');
  if (!instagram.length) return { ok: false, error: 'no_instagram_posts' };

  const integrations = new Map((await visibleIntegrations(owners, false)).map((i) => [i.id, i]));
  const result = { ok: true as const, updated: [] as Array<{ postId: string; profile: string | null }>, skipped: [] as Array<{ postId: string; profile: string | null; message: string }>, processing: 0 };
  for (const row of instagram) {
    const integration = integrations.get(row.integration_id);
    const profile = integration?.profile ?? row.account_profile ?? null;
    if (row.state === 'PROCESSING') {
      result.processing++;
      continue;
    }
    if (!['QUEUE', 'ERROR', 'DRAFT', 'SCRUB'].includes(row.state)) {
      result.skipped.push({ postId: row.id, profile, message: `already ${row.state === 'MANUAL' ? 'posted manually' : row.state.toLowerCase()}` });
      continue;
    }
    const { trialReel: _t, trialGraduation: _g, ...rest } = safeSettings(row.settings);
    let next: Record<string, unknown> = rest;
    if (enabled) {
      const problem = integration ? trialReelProblem(integration, safeMedia(row.media)) : 'account not found';
      if (problem) {
        result.skipped.push({ postId: row.id, profile, message: problem });
        continue;
      }
      next = { ...rest, trialReel: true, trialGraduation: trialGraduation({ trialGraduation: graduation }) as TrialGraduation };
    }
    if (await socialStore.updatePostSettings(row.owner_id, row.id, next)) result.updated.push({ postId: row.id, profile });
    else result.skipped.push({ postId: row.id, profile, message: 'changed while updating — retry' });
  }
  return result;
}

/** PROCESSING rows survive; `processing` > 0 means some rows stayed. */
export async function deleteVisible(owners: string[], groupId: string): Promise<{ deleted: number; processing: number; mismatched: number }> {
  const { processing, count, mismatched } = await applyToOwners(owners, 'deleted', (ownerId) => socialStore.deleteGroup(ownerId, groupId));
  return { deleted: count, processing, mismatched };
}

function parseCurve(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
