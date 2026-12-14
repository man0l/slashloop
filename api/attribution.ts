// POST /api/attribution — store how a new user found us (SLA-1916).
// GET  /api/attribution — read back what is stored for the caller.
//
// The site captures the first touch (utm_*, landing path, referrer host) plus
// the tool page whose sign-up CTA was clicked, and posts it right after the
// first sign-in. First write wins: a stored attribution is never overwritten,
// and a user whose account is already a day old is not tagged (a returning
// customer signing in from an unrelated link is not a sign-up). The per
// tool/page report is in docs/signup-attribution.md.

import { requireAuth, jsonResponse } from '../src/lib/authz.js';
import { corsPreflight } from '../src/lib/cors.js';
import { db } from '../src/db.js';
import { isFreshSignup, parseAttribution } from '../src/lib/attribution.js';

export async function OPTIONS(request: Request): Promise<Response> {
  return corsPreflight(request);
}

const SELECT = {
  attrSource: true,
  attrMedium: true,
  attrCampaign: true,
  attrContent: true,
  attrTerm: true,
  attrLandingPath: true,
  attrReferrer: true,
  attrCtaPath: true,
  attrCtaContent: true,
  attrTouchedAt: true,
  attrAt: true,
} as const;

export async function GET(request: Request): Promise<Response> {
  const auth = await requireAuth(request);
  if (!auth.ok) return auth.response;
  const user = await db.user.findUnique({ where: { id: auth.userId }, select: SELECT });
  return jsonResponse(200, { attribution: user?.attrAt ? user : null }, request);
}

export async function POST(request: Request): Promise<Response> {
  const auth = await requireAuth(request);
  if (!auth.ok) return auth.response;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_json' }, request);
  }
  const input = parseAttribution(raw);
  if (!input) return jsonResponse(400, { error: 'source and a landingPath starting with / are required' }, request);

  const existing = await db.user.findUnique({ where: { id: auth.userId }, select: { attrAt: true } });
  if (existing?.attrAt) return jsonResponse(200, { recorded: false, reason: 'already_attributed' }, request);

  const oldest = await db.workspace.findFirst({
    where: { ownerId: auth.userId },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  if (!isFreshSignup(oldest?.createdAt)) return jsonResponse(200, { recorded: false, reason: 'existing_account' }, request);

  // The User mirror row may not exist yet; create it, then write the columns
  // only while attrAt is still NULL so a concurrent second call cannot overwrite.
  await db.user.upsert({
    where: { id: auth.userId },
    create: { id: auth.userId, email: auth.email ?? '' },
    update: {},
  });
  const { count } = await db.user.updateMany({
    where: { id: auth.userId, attrAt: null },
    data: {
      attrSource: input.source,
      attrMedium: input.medium,
      attrCampaign: input.campaign,
      attrContent: input.content,
      attrTerm: input.term,
      attrLandingPath: input.landingPath,
      attrReferrer: input.referrer,
      attrCtaPath: input.ctaPath,
      attrCtaContent: input.ctaContent,
      attrTouchedAt: input.touchedAt,
      attrAt: new Date(),
    },
  });
  return jsonResponse(200, { recorded: count > 0, ...(count > 0 ? {} : { reason: 'already_attributed' }) }, request);
}
