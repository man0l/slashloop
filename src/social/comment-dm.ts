// Comment-to-DM — when someone comments on a post of a connected Instagram
// account, send them one DM through Meta's Private Replies API
// (developers.facebook.com/docs/instagram-platform/private-replies).
//
// Rules live in social_comment_dm_rules (0040 migration), one per account:
// a message, optional keywords, on/off. The rule's account must have been
// connected through the comment-DM link (connect_instagram_comment_dm), which
// adds instagram_business_manage_comments + instagram_business_manage_messages
// to the usual Instagram scopes.
//
// How comments are found: polling, riding the social cron tick
// (api/cron/social.ts) like the metrics sync. Comment webhooks need Advanced
// Access on manage_comments; polling works with Standard Access too, so the
// account owner can use the feature before App Review. Each run reads the
// account's latest MEDIA_PER_RUN posts and their newest comments, and answers
// the ones written after the rule was turned on and inside Meta's 7-day reply
// window. A comment is claimed in social_comment_dms before its DM is sent —
// that row is the dedupe, so no comment is answered twice.
//
// Bounded like every other tick step: RULES_PER_TICK rules, MEDIA_PER_RUN
// listings and MAX_DMS_PER_RUN sends per rule (≈ 12 subrequests a rule). A
// rule with more matching comments than that continues on the next tick.

import { createRegistry, getProvider } from './registry.js';
import { ReconnectError, RefreshTokenError, isSubrequestLimit, isTransientError } from './errors.js';
import { rawBatch } from '../store.js';
import type { InstagramComment, InstagramProvider } from './providers/instagram.js';
import type { SocialConfig } from './types.js';

/** Meta accepts a Private Reply only within 7 days of the comment. Keep an
 *  hour of margin so a send that starts in time does not land outside it. */
export const REPLY_WINDOW_SECONDS = 7 * 24 * 3600 - 3600;
/** How often a healthy rule re-reads its account (the cron ticks every 2 min). */
export const RULE_INTERVAL_SECONDS = 60;
export const RULES_PER_TICK = 1;
export const MEDIA_PER_RUN = 5;
export const COMMENTS_PER_MEDIA = 50;
export const MAX_DMS_PER_RUN = 5;
export const MAX_KEYWORDS = 10;
export const MAX_MESSAGE_LENGTH = 1000;

/** Rule as stored, plus the integration fields the tick needs. */
export interface CommentDmRuleRow {
  id: string;
  owner_id: string;
  integration_id: string;
  enabled: number;
  /** JSON string[]. */
  keywords: string;
  message: string;
  enabled_at: number;
  next_at: number;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface DueCommentDmRule extends CommentDmRuleRow {
  token: string;
  internal_id: string;
  profile: string | null;
}

export interface CommentDmLogRow {
  integration_id: string;
  comment_id: string;
  media_id: string;
  commenter: string | null;
  comment_text: string | null;
  status: 'sending' | 'sent' | 'failed' | 'skipped';
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface CommentDmReport {
  due: number;
  sent: number;
  failed: number;
  skipped: number;
  /** Rules whose account read failed this tick. */
  errors: number;
}

// ── keyword matching ─────────────────────────────────────────────────────────

/** Trim, lowercase, drop empties and duplicates. */
export function normalizeKeywords(keywords: string[]): string[] {
  return [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))];
}

export function parseKeywords(stored: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(stored ?? '[]');
    return Array.isArray(parsed) ? normalizeKeywords(parsed.filter((k): k is string => typeof k === 'string')) : [];
  } catch {
    return [];
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when the comment contains any keyword as a whole word (case-insensitive,
 *  Unicode-aware), or when there are no keywords. "APP" matches "App please!"
 *  but not "happy". */
export function matchesKeywords(text: string, keywords: string[]): boolean {
  if (!keywords.length) return true;
  return keywords.some((keyword) => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(keyword)}($|[^\\p{L}\\p{N}_])`, 'iu').test(text));
}

/** A permission the account never granted, or Meta withdrew: the user has to
 *  reconnect through the comment-DM link. */
export function isPermissionProblem(err: unknown): boolean {
  if (err instanceof ReconnectError) return true;
  const message = err instanceof Error ? err.message : String(err);
  const detail = (err as { detail?: string })?.detail ?? '';
  return /permission|\(#10\)|\(#200\)|"code":\s*(10|200|230)\b|manage_comments|manage_messages/i.test(`${message} ${detail}`);
}

export const MISSING_PERMISSION_MESSAGE =
  'missing_permission: this Instagram account was connected without comment and messaging access. Open the link from connect_instagram_comment_dm and log in again.';

// ── store ────────────────────────────────────────────────────────────────────

function rows<T>(result: unknown[][]): T[] {
  return (result[0] ?? []) as T[];
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export async function getRule(integrationId: string): Promise<CommentDmRuleRow | undefined> {
  return rows<CommentDmRuleRow>(
    await rawBatch([{ sql: 'SELECT * FROM social_comment_dm_rules WHERE integration_id = ?1', params: [integrationId] }]),
  )[0];
}

/** Create or replace the account's rule. Turning a rule on (from off or new)
 *  restarts enabled_at, so comments written while it was off stay unanswered. */
export async function upsertRule(input: {
  ownerId: string;
  integrationId: string;
  enabled: boolean;
  keywords: string[];
  message: string;
  now?: number;
}): Promise<CommentDmRuleRow> {
  const now = input.now ?? nowSeconds();
  const id = crypto.randomUUID();
  const result = await rawBatch([
    {
      sql: `INSERT INTO social_comment_dm_rules (id, owner_id, integration_id, enabled, keywords, message, enabled_at, next_at, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?7, ?7)
            ON CONFLICT (integration_id) DO UPDATE SET
              enabled_at = CASE WHEN excluded.enabled = 1 AND social_comment_dm_rules.enabled = 0 THEN excluded.enabled_at ELSE social_comment_dm_rules.enabled_at END,
              enabled = excluded.enabled,
              keywords = excluded.keywords,
              message = excluded.message,
              next_at = 0,
              last_error = CASE WHEN excluded.enabled = 1 THEN NULL ELSE social_comment_dm_rules.last_error END,
              updated_at = excluded.updated_at
            RETURNING *`,
      params: [id, input.ownerId, input.integrationId, input.enabled ? 1 : 0, JSON.stringify(normalizeKeywords(input.keywords)), input.message, now],
    },
  ]);
  return rows<CommentDmRuleRow>(result)[0]!;
}

export async function recentLog(integrationId: string, limit: number): Promise<CommentDmLogRow[]> {
  return rows<CommentDmLogRow>(
    await rawBatch([
      {
        sql: `SELECT * FROM social_comment_dms WHERE integration_id = ?1 AND status != 'skipped' ORDER BY created_at DESC LIMIT ?2`,
        params: [integrationId, limit],
      },
    ]),
  );
}

async function dueRules(limit: number, now: number): Promise<DueCommentDmRule[]> {
  return rows<DueCommentDmRule>(
    await rawBatch([
      {
        sql: `SELECT r.*, i.token AS token, i.internal_id AS internal_id, i.profile AS profile
              FROM social_comment_dm_rules r JOIN social_integrations i ON i.id = r.integration_id
              WHERE r.enabled = 1 AND r.next_at <= ?1
                AND i.provider = 'instagram' AND i.refresh_needed = 0 AND i.disabled = 0
              ORDER BY r.next_at ASC LIMIT ?2`,
        params: [now, limit],
      },
    ]),
  );
}

async function handledIds(integrationId: string, commentIds: string[]): Promise<Set<string>> {
  if (!commentIds.length) return new Set();
  const list = commentIds.map((_, i) => `?${i + 2}`).join(', ');
  const found = rows<{ comment_id: string }>(
    await rawBatch([
      { sql: `SELECT comment_id FROM social_comment_dms WHERE integration_id = ?1 AND comment_id IN (${list})`, params: [integrationId, ...commentIds] },
    ]),
  );
  return new Set(found.map((r) => r.comment_id));
}

/** Insert the comment's log row; true only for the caller that inserted it. */
async function claim(integrationId: string, comment: InstagramComment, status: 'sending' | 'skipped', now: number): Promise<boolean> {
  const result = await rawBatch([
    {
      sql: `INSERT INTO social_comment_dms (integration_id, comment_id, media_id, commenter, comment_text, status, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
            ON CONFLICT (integration_id, comment_id) DO NOTHING
            RETURNING comment_id`,
      params: [integrationId, comment.id, comment.mediaId, comment.username || null, comment.text.slice(0, 500), status, now],
    },
  ]);
  return rows(result).length > 0;
}

async function finish(integrationId: string, commentId: string, status: 'sent' | 'failed', error: string | null, now: number): Promise<void> {
  await rawBatch([
    {
      sql: 'UPDATE social_comment_dms SET status = ?3, error = ?4, updated_at = ?5 WHERE integration_id = ?1 AND comment_id = ?2',
      params: [integrationId, commentId, status, error, now],
    },
  ]);
}

/** Drop a claim whose send failed for a transient reason, so the next run
 *  tries again (a repeat that did reach Meta is refused: one reply per comment). */
async function release(integrationId: string, commentId: string): Promise<void> {
  await rawBatch([
    { sql: "DELETE FROM social_comment_dms WHERE integration_id = ?1 AND comment_id = ?2 AND status = 'sending'", params: [integrationId, commentId] },
  ]);
}

async function markRun(ruleId: string, nextAt: number, error: string | null, now: number): Promise<void> {
  await rawBatch([
    { sql: 'UPDATE social_comment_dm_rules SET next_at = ?2, last_error = ?3, last_run_at = ?4 WHERE id = ?1', params: [ruleId, nextAt, error, now] },
  ]);
}

// ── tick ─────────────────────────────────────────────────────────────────────

type CommentReader = Pick<InstagramProvider, 'recentMedia' | 'mediaComments' | 'sendPrivateReply'>;

export interface CommentDmDeps {
  dueRules: (limit: number, now: number) => Promise<DueCommentDmRule[]>;
  instagram: () => CommentReader;
  handledIds: (integrationId: string, commentIds: string[]) => Promise<Set<string>>;
  claim: (integrationId: string, comment: InstagramComment, status: 'sending' | 'skipped', now: number) => Promise<boolean>;
  finish: (integrationId: string, commentId: string, status: 'sent' | 'failed', error: string | null, now: number) => Promise<void>;
  release: (integrationId: string, commentId: string) => Promise<void>;
  markRun: (ruleId: string, nextAt: number, error: string | null, now: number) => Promise<void>;
}

export function defaultCommentDmDeps(cfg: SocialConfig): CommentDmDeps {
  return {
    dueRules,
    instagram: () => getProvider(createRegistry(cfg), 'instagram') as unknown as InstagramProvider,
    handledIds,
    claim,
    finish,
    release,
    markRun,
  };
}

function short(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200);
}

/** Comments the rule may answer, oldest first: written after the rule was
 *  turned on, inside the reply window, and not by the account itself. */
export function candidateComments(comments: InstagramComment[], rule: DueCommentDmRule, now: number): InstagramComment[] {
  const since = Math.max(rule.enabled_at, now - REPLY_WINDOW_SECONDS);
  const self = (rule.profile ?? '').toLowerCase();
  return comments
    .filter((c) => c.createdAt >= since)
    .filter((c) => c.fromId !== rule.internal_id && !(self && c.username.toLowerCase() === self))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function socialCommentDmTick(
  cfg: SocialConfig,
  options: { limit?: number; nowSeconds?: number; deps?: CommentDmDeps } = {},
): Promise<CommentDmReport> {
  const now = options.nowSeconds ?? nowSeconds();
  const d = options.deps ?? defaultCommentDmDeps(cfg);
  const due = await d.dueRules(options.limit ?? RULES_PER_TICK, now);
  const report: CommentDmReport = { due: due.length, sent: 0, failed: 0, skipped: 0, errors: 0 };
  if (!due.length) return report;
  const instagram = d.instagram();

  for (const rule of due) {
    const keywords = parseKeywords(rule.keywords);
    let comments: InstagramComment[] = [];
    try {
      const media = await instagram.recentMedia(rule.token, 0, MEDIA_PER_RUN);
      for (const m of media) comments.push(...(await instagram.mediaComments(rule.token, m.id, COMMENTS_PER_MEDIA)));
    } catch (err) {
      report.errors++;
      if (isSubrequestLimit(err)) break; // leave the rule due; a fresh invocation retries it
      if (isPermissionProblem(err)) {
        await d.markRun(rule.id, now + 3600, MISSING_PERMISSION_MESSAGE, now);
      } else if (err instanceof RefreshTokenError) {
        // The refresh scan renews or flags the token; look again later.
        await d.markRun(rule.id, now + 900, `token: ${short(err)}`, now);
      } else {
        await d.markRun(rule.id, now + (isTransientError(err) ? 300 : 900), `read failed: ${short(err)}`, now);
      }
      console.warn(`[social] comment-dm read failed for rule ${rule.id}: ${short(err)}`);
      continue;
    }

    comments = candidateComments(comments, rule, now);
    const handled = await d.handledIds(rule.integration_id, comments.map((c) => c.id));
    let sends = 0;
    let more = false;
    let stopError: string | null = null;

    for (const comment of comments) {
      if (handled.has(comment.id)) continue;
      if (!matchesKeywords(comment.text, keywords)) {
        if (await d.claim(rule.integration_id, comment, 'skipped', now)) report.skipped++;
        continue;
      }
      if (sends >= MAX_DMS_PER_RUN) {
        more = true;
        break;
      }
      if (!(await d.claim(rule.integration_id, comment, 'sending', now))) continue; // another tick has it
      sends++;
      try {
        await instagram.sendPrivateReply(rule.token, rule.internal_id, comment.id, rule.message);
        await d.finish(rule.integration_id, comment.id, 'sent', null, now);
        report.sent++;
      } catch (err) {
        if (isSubrequestLimit(err) || isTransientError(err)) {
          await d.release(rule.integration_id, comment.id);
          more = isSubrequestLimit(err);
          if (more) break;
          continue;
        }
        await d.finish(rule.integration_id, comment.id, 'failed', short(err), now);
        report.failed++;
        if (isPermissionProblem(err)) {
          stopError = MISSING_PERMISSION_MESSAGE;
          break;
        }
      }
    }

    const nextAt = stopError ? now + 3600 : more ? now : now + RULE_INTERVAL_SECONDS;
    await d.markRun(rule.id, nextAt, stopError, now);
  }
  return report;
}
