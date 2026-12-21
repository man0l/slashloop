// /api/social/comment-dm — the comment-to-DM rule of one connected Instagram
// account (src/social/comment-dm.ts), for the site's account sheet.
//
//   GET /api/social/comment-dm?id=<integrationId> → { rule, recent }
//   PATCH /api/social/comment-dm?id=<integrationId>  body { enabled, message, keywords }
//                                                  → { rule }
//
// Same ownership rule as disconnecting and tagging: the user who connected the
// account, or the owner of a workspace it is shared through. 404 unknown id,
// 403 not yours, 400 not Instagram / bad body.

import { verifySupabaseJwt } from '../remote/auth.js';
import { corsHeaders, corsPreflight } from '../src/lib/cors.js';
import { socialStore } from '../src/social/index.js';
import { MAX_KEYWORDS, MAX_MESSAGE_LENGTH, getRule, normalizeKeywords, parseKeywords, recentLog, upsertRule, type CommentDmLogRow, type CommentDmRuleRow } from '../src/social/comment-dm.js';
import type { SocialIntegrationRow } from '../src/social/types.js';
import { canDisconnect } from './social.js';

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

export function presentRule(rule: CommentDmRuleRow | undefined) {
  if (!rule) return null;
  return {
    enabled: rule.enabled === 1,
    message: rule.message,
    keywords: parseKeywords(rule.keywords),
    answersCommentsSince: rule.enabled_at,
    lastCheckedAt: rule.last_run_at,
    // Fixed code first ('missing_permission: …') so the site can offer the reconnect.
    lastError: rule.last_error,
    needsCommentAccess: Boolean(rule.last_error?.startsWith('missing_permission')),
  };
}

export function presentLog(rows: CommentDmLogRow[]) {
  return rows.map((r) => ({ commentId: r.comment_id, commenter: r.commenter, comment: r.comment_text, status: r.status, error: r.error, at: r.updated_at }));
}

async function ownedInstagram(request: Request): Promise<{ row: SocialIntegrationRow } | Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);
  const id = new URL(request.url).searchParams.get('id');
  if (!id) return json(400, { error: 'missing_id' }, request);
  const row = await socialStore.getIntegration(id);
  if (!row) return json(404, { error: 'not_found' }, request);
  if (!(await canDisconnect(row.owner_id, claims.sub))) return json(403, { error: 'not_owner' }, request);
  if (row.provider !== 'instagram') return json(400, { error: 'not_instagram', message: 'Comment-to-DM works on Instagram accounts only.' }, request);
  return { row };
}

export async function OPTIONS(request: Request): Promise<Response> {
  return corsPreflight(request);
}

export async function GET(request: Request): Promise<Response> {
  const owned = await ownedInstagram(request);
  if (owned instanceof Response) return owned;
  const [rule, log] = await Promise.all([getRule(owned.row.id), recentLog(owned.row.id, 20)]);
  return json(200, { rule: presentRule(rule), recent: presentLog(log) }, request);
}

export async function PATCH(request: Request): Promise<Response> {
  const owned = await ownedInstagram(request);
  if (owned instanceof Response) return owned;
  const body = (await request.json().catch(() => null)) as { enabled?: unknown; message?: unknown; keywords?: unknown } | null;
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    return json(400, { error: 'invalid_message', message: `The DM text must be 1 to ${MAX_MESSAGE_LENGTH} characters.` }, request);
  }
  if (body?.keywords !== undefined && !(Array.isArray(body.keywords) && body.keywords.every((k) => typeof k === 'string'))) {
    return json(400, { error: 'invalid_keywords', message: 'keywords must be a list of words.' }, request);
  }
  const keywords = normalizeKeywords((body?.keywords as string[] | undefined) ?? []);
  if (keywords.length > MAX_KEYWORDS) return json(400, { error: 'too_many_keywords', message: `At most ${MAX_KEYWORDS} keywords.` }, request);
  const rule = await upsertRule({ ownerId: owned.row.owner_id, integrationId: owned.row.id, enabled: body?.enabled !== false, keywords, message });
  return json(200, { rule: presentRule(rule) }, request);
}
