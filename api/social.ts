// /api/social — connected platform accounts + OAuth connect URL.
//
//   GET    /api/social/integrations      → list (tokens stripped)
//   POST   /api/social/integrations?connect=<provider>
//                                         → { url } to open the consent screen
//   POST   /api/social/integrations?connect=instagram&features=comment_dm
//                                         → same, also asking for comment +
//                                           messaging access (comment-to-DM)
//   DELETE /api/social/integrations?id=  → disconnect (+ delete its posts);
//                                         404 unknown id, 403 not yours/your teammate's
//
// All three are authed fetches from the site (Supabase token, ownership =
// JWT sub). The browser-facing OAuth callback is a separate module —
// api/social-callback.ts — because the platform's redirect is a plain GET
// and this router dispatches one HTTP method set per module.

import { verifySupabaseJwt } from '../remote/auth.js';
import { parseStoredTags, laneAndPrimary } from '../src/social/rotation.js';
import { trialEligibility } from '../src/social/trial-reels.js';
import { corsHeaders, corsPreflight } from '../src/lib/cors.js';
import { COMMENT_DM_SCOPES, type InstagramProvider } from '../src/social/providers/instagram.js';
import { signOAuthState, socialStore, getProvider, visibleOwnerIds, managedOwnerIds, createRegistry, type SocialConfig, type ProviderId } from '../src/social/index.js';

const PROVIDERS: ProviderId[] = ['tiktok', 'youtube', 'instagram', 'threads', 'pinterest', 'facebook'];

/** The slashloop Meta app (developers.facebook.com/apps/1817307489408008). */
const FACEBOOK_APP_ID = '1817307489408008';
/** Its Facebook Login for Business configuration "Slashloop Page publishing"
 *  (user access token; pages_show_list, pages_read_engagement, pages_manage_posts). */
const FACEBOOK_PAGES_CONFIG_ID = '4606372189629641';

/** Slashloop users whose TikTok connect goes through the Sandbox app. TikTok
 *  only grants a scope still under review (video.list) to the Sandbox client,
 *  so the review flow runs on the live site without touching other users. */
const TIKTOK_SANDBOX_OWNERS = new Set(['c0223f61-a0f4-4b41-8ee7-2a92c4f12806']);

function tiktokSandbox(): SocialConfig['tiktokSandbox'] {
  const clientId = process.env.SOCIAL_TIKTOK_SANDBOX_CLIENT_ID;
  const clientSecret = process.env.SOCIAL_TIKTOK_SANDBOX_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/** The config an OAuth connect by `sub` runs with. */
export function connectConfig(sub: string): SocialConfig {
  const cfg = socialConfigFromEnv();
  return cfg.tiktokSandbox && TIKTOK_SANDBOX_OWNERS.has(sub) ? { ...cfg, tiktok: { ...cfg.tiktokSandbox, sandbox: true } } : cfg;
}

export function socialConfigFromEnv(): SocialConfig {
  return {
    tiktokSandbox: tiktokSandbox(),
    // Stream drives the metadata scrub (video re-encode); absent = video
    // scrubbing fails with a setup message instead of silently skipping.
    scrub:
      process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_STREAM_TOKEN
        ? { accountId: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_STREAM_TOKEN }
        : undefined,
    tiktok: process.env.SOCIAL_TIKTOK_CLIENT_ID
      ? { clientId: process.env.SOCIAL_TIKTOK_CLIENT_ID, clientSecret: process.env.SOCIAL_TIKTOK_CLIENT_SECRET ?? '' }
      : undefined,
    youtube: process.env.SOCIAL_GOOGLE_CLIENT_ID
      ? { clientId: process.env.SOCIAL_GOOGLE_CLIENT_ID, clientSecret: process.env.SOCIAL_GOOGLE_CLIENT_SECRET ?? '' }
      : undefined,
    instagram: process.env.SOCIAL_META_CLIENT_ID
      ? {
          clientId: process.env.SOCIAL_META_CLIENT_ID,
          clientSecret: process.env.SOCIAL_META_CLIENT_SECRET ?? '',
          graphVersion: process.env.SOCIAL_META_GRAPH_VERSION,
        }
      : undefined,
    threads: process.env.SOCIAL_THREADS_CLIENT_ID
      ? { clientId: process.env.SOCIAL_THREADS_CLIENT_ID, clientSecret: process.env.SOCIAL_THREADS_CLIENT_SECRET ?? '' }
      : undefined,
    pinterest: process.env.SOCIAL_PINTEREST_CLIENT_ID
      ? { clientId: process.env.SOCIAL_PINTEREST_CLIENT_ID, clientSecret: process.env.SOCIAL_PINTEREST_CLIENT_SECRET ?? '' }
      : undefined,
    // Only the app secret needs a binding (the Worker sits at the Free-plan
    // var cap): the app id and the Login for Business config id are public
    // and default to the slashloop Meta app's ("Slashloop Page publishing").
    facebook: process.env.SOCIAL_FACEBOOK_CLIENT_SECRET
      ? {
          clientId: process.env.SOCIAL_FACEBOOK_CLIENT_ID ?? FACEBOOK_APP_ID,
          clientSecret: process.env.SOCIAL_FACEBOOK_CLIENT_SECRET,
          configId: process.env.SOCIAL_FACEBOOK_CONFIG_ID ?? FACEBOOK_PAGES_CONFIG_ID,
          graphVersion: process.env.SOCIAL_META_GRAPH_VERSION,
        }
      : undefined,
  };
}

export function workerOrigin(request: Request): string {
  return (process.env.PUBLIC_URL ?? new URL(request.url).origin).replace(/\/$/, '');
}

export function stateSecret(): string {
  return process.env.SOCIAL_OAUTH_SECRET ?? process.env.CRON_SECRET ?? '';
}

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

export async function GET(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  // ?destinations=<integrationId> — per-post destinations inside a connected
  // account (Pinterest boards) for the composer's picker. Visible to anyone
  // who can see the integration (same team-share rule as the list below).
  const destinationsFor = new URL(request.url).searchParams.get('destinations');
  if (destinationsFor) return listDestinations(request, claims, destinationsFor);

  // Team-shared visibility: connected accounts of teammates (both
  // directions across workspace shares) appear alongside the caller's own.
  // Rows stay owned by their connector — the connector (or the workspace
  // owner they are shared with) disconnects.
  // Accounts whose token expired are included (needsReconnect: true) so the
  // calendar can show them with a Reconnect prompt instead of hiding them.
  const owners = await visibleOwnerIds(claims.sub, claims.email);
  const seen = new Set<string>();
  const integrations = (
    await Promise.all(owners.map((ownerId) => socialStore.listAllIntegrationsForOwner(ownerId)))
  )
    .flat()
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  // Which platforms have developer-app credentials on this deployment —
  // the site hides connect buttons for the rest instead of erroring on click.
  const cfg = socialConfigFromEnv();
  const configured = [cfg.tiktok && 'tiktok', cfg.youtube && 'youtube', cfg.instagram && 'instagram', cfg.threads && 'threads', cfg.pinterest && 'pinterest', cfg.facebook && 'facebook'].filter(Boolean);
  return json(200, { integrations: integrations.map(sanitizeIntegration), configured }, request);
}

async function listDestinations(request: Request, claims: { sub: string; email?: string }, integrationId: string): Promise<Response> {
  const integration = await socialStore.getIntegration(integrationId);
  if (!integration) return json(404, { error: 'not_found' }, request);
  const owners = await visibleOwnerIds(claims.sub, claims.email);
  if (!owners.includes(integration.owner_id)) return json(404, { error: 'not_found' }, request);

  const cfg = socialConfigFromEnv();
  const registry = createRegistry(cfg);
  let provider;
  try {
    provider = getProvider(registry, integration.provider);
  } catch {
    return json(400, { error: 'provider_not_configured' }, request);
  }
  if (!provider.listDestinations) return json(200, { destinations: [] }, request);

  // Same freshen-if-expiring rule as the publishing engine (10-minute margin).
  let token = integration.token;
  const now = Math.floor(Date.now() / 1000);
  if (integration.token_expires_at !== null && integration.token_expires_at <= now + 600 && integration.refresh_token) {
    try {
      const refreshed = await provider.refreshToken(cfg, integration.refresh_token);
      token = refreshed.accessToken;
      await socialStore.updateIntegrationTokens(integration.id, token, refreshed.refreshToken, now + (refreshed.expiresIn ?? 0));
    } catch {
      return json(409, { error: 'reconnect_required' }, request);
    }
  }

  try {
    const destinations = await provider.listDestinations(cfg, token, {
      internalId: integration.internal_id,
      profile: integration.profile ?? '',
    });
    return json(200, { destinations }, request);
  } catch (err) {
    console.error(`[social] ${integration.provider} destinations failed: ${(err as Error).message}`);
    return json(502, { error: 'destinations_unavailable', message: (err as Error).message }, request);
  }
}

export async function POST(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const provider = new URL(request.url).searchParams.get('connect');
  if (!provider || !PROVIDERS.includes(provider as ProviderId)) {
    return json(400, { error: 'unknown_provider' }, request);
  }

  const cfg = connectConfig(claims.sub);
  const registry = createRegistry(cfg);
  let providerImpl;
  try {
    providerImpl = getProvider(registry, provider);
  } catch {
    return json(400, { error: 'provider_not_configured' }, request);
  }

  const state = await signOAuthState(stateSecret(), claims.sub);
  const redirectUri = `${workerOrigin(request)}/api/social/callback/${provider}`;
  const wantsCommentDm = provider === 'instagram' && new URL(request.url).searchParams.get('features') === 'comment_dm';
  const url = wantsCommentDm
    ? await (providerImpl as InstagramProvider).generateAuthUrl(cfg, redirectUri, state, { extraScopes: COMMENT_DM_SCOPES })
    : await providerImpl.generateAuthUrl(cfg, redirectUri, state);
  return json(200, { url }, request);
}

export async function DELETE(request: Request): Promise<Response> {
  const claims = await authenticate(request);
  if (!claims) return json(401, { error: 'invalid_token' }, request);

  const id = new URL(request.url).searchParams.get('id');
  if (!id) return json(400, { error: 'missing_id' }, request);

  // Same rule as tagging: the connector, or the owner of a workspace the
  // account is shared through. Teammates' accounts show up in the owner's
  // calendar (visibleOwnerIds), so a stale duplicate left behind by a
  // reconnect from another login must be removable from there — and a
  // no-op must not report success.
  const row = await socialStore.getIntegration(id);
  if (!row) return json(404, { error: 'not_found' }, request);
  if (!(await canDisconnect(row.owner_id, claims.sub))) return json(403, { error: 'not_owner' }, request);

  await socialStore.deleteIntegration(id, row.owner_id);
  return json(200, { ok: true }, request);
}

export async function canDisconnect(
  rowOwnerId: string,
  callerId: string,
  managedOwners: (userId: string) => Promise<string[]> = managedOwnerIds,
): Promise<boolean> {
  return rowOwnerId === callerId || (await managedOwners(callerId)).includes(rowOwnerId);
}

export function sanitizeIntegration(row: {
  id: string;
  provider: string;
  profile: string | null;
  name: string | null;
  picture: string | null;
  refresh_needed: number;
  disabled: number;
  error: string | null;
  tags?: string | null;
  followers?: number | null;
  account_type?: string | null;
}) {
  const tags = parseStoredTags(row.tags);
  const { lane, primary } = laneAndPrimary(tags);
  return {
    id: row.id,
    provider: row.provider,
    profile: row.profile,
    name: row.name,
    picture: row.picture,
    needsReconnect: Boolean(row.refresh_needed),
    disabled: Boolean(row.disabled),
    error: row.error,
    tags,
    lane,
    primary,
    ...(row.provider === 'instagram' ? { trialReels: trialEligibility(row) } : {}),
  };
}
