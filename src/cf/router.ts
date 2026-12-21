// Worker request router — mirrors vercel.json's rewrites 1:1.
//
// Vercel's `src → dest + query injection` table becomes a regex list that
// rewrites the incoming URL and dispatches by HTTP method to the SAME
// handler modules (api/*.ts export per-method Web-standard handlers, e.g.
// `export async function POST(request: Request)`), so the migration moves
// hosting without touching handler logic. Exception: /mcp is served by the
// Cloudflare-native module (./mcp.ts — createMcpHandler, no transport
// boilerplate). Order matters exactly like it did
// in vercel.json: specific actions before generic `/:id` captures.

import * as mcp from './mcp.js';
import * as gallery from '../../api/gallery.js';
import * as showcase from '../../api/showcase.js';
import * as showcaseOwn from '../../api/showcase-own.js';
import * as sources from '../../api/sources.js';
import * as videos from '../../api/videos.js';
import * as experiments from '../../api/experiments.js';
import * as workspaces from '../../api/workspaces.js';
import * as billing from '../../api/billing.js';
import * as digestSettings from '../../api/digest-settings.js';
import * as attribution from '../../api/attribution.js';
import * as stripeWebhook from '../../api/stripe/webhook.js';
import * as videoRecreateCron from './video-recreate-cron.js';
import * as cronDigest from '../../api/cron/digest.js';
import * as cronRetention from '../../api/cron/media-retention.js';
import * as cronSocial from '../../api/cron/social.js';
import * as socialIntegrations from '../../api/social.js';
import * as socialCallback from '../../api/social-callback.js';
import * as socialPosts from '../../api/social-posts.js';
import * as socialCommentDm from '../../api/social-comment-dm.js';
import * as socialStats from '../../api/social-stats.js';
import * as socialStatsDay from '../../api/social-stats-day.js';
import * as socialUpload from '../../api/social-upload.js';
import * as socialUploadRaw from '../../api/social-upload-raw.js';
import * as internalRawBatch from './internal.js';
import * as mediaRoutes from './media-routes.js';
import * as toolsCreators from './tools-creators.js';
import * as toolsLookup from './tools-lookup.js';
import * as oauthAuthorize from './oauth-authorize.js';
import * as appPair from '../../api/app-pair.js';
import type { Env } from './env.js';
import { loginPage, consentPage, appPairPage } from '../../remote/pages.js';
import { AUTHORIZATION_SERVER } from '../../remote/mcp-server.js';
import { corsHeaders } from '../lib/cors.js';
import { healthBody } from './health.js';
import { mcpiVerifyResponse } from './mcpi-verify.js';
import { allagentsProofResponse } from './allagents-proof.js';

type HandlerModule = Record<string, unknown>;

interface Route {
  re: RegExp;
  mod?: HandlerModule;
  /** Static query params injected before dispatch (vercel.json dest params). */
  inject?: Record<string, string>;
  /** Non-module handlers (the pages set, re-implemented below). */
  page?: 'well-known' | 'mcpi-verify' | 'allagents-proof' | 'login' | 'consent' | 'app-pair' | 'health' | '404';
}

/** PUBLIC_URL wins, else the request origin — same rule as api/mcp.ts. */
function originOf(url: URL): string {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  return `${url.protocol}//${url.host}`;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// The pages set — Web-standard ports of remote/handlers.ts handle* (the Node
// versions stay for remote/dev.ts).
function servePage(page: NonNullable<Route['page']>, url: URL): Response {
  const origin = originOf(url);
  switch (page) {
    case 'well-known':
      // RFC 9728 protected-resource metadata. The OAuthProvider owns this
      // endpoint in production (it also serves authorization-server metadata at
      // /.well-known/oauth-authorization-server); this static body is the
      // fallback used by defaultHandler/local paths.
      return jsonResponse({ resource: `${origin}/mcp`, authorization_servers: [AUTHORIZATION_SERVER] });
    case 'mcpi-verify':
      return mcpiVerifyResponse();
    case 'allagents-proof':
      return allagentsProofResponse();
    case 'login':
      return htmlResponse(loginPage());
    case 'consent':
      return htmlResponse(consentPage());
    case 'app-pair':
      return htmlResponse(appPairPage());
    case '404':
      return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    case 'health':
    default:
      return jsonResponse(healthBody(origin, AUTHORIZATION_SERVER));
  }
}

// Ordered exactly like vercel.json's routes array.
const ROUTES: Route[] = [
  { re: /^\/mcp$/, mod: mcp },
  { re: /^\/\.well-known\/oauth-protected-resource$/, page: 'well-known' },
  // OAuthProvider authorize endpoint (advertised in its metadata, served by
  // the defaultHandler): Phase 1 reuses the Supabase login page. Completing
  // the provider browser flow (parseAuthRequest → approve → grant) is later.
  { re: /^\/\.well-known\/mcpi-verify$/, page: 'mcpi-verify' },
  { re: /^\/\.well-known\/allagents-proof\.txt$/, page: 'allagents-proof' },
  { re: /^\/authorize$/, page: 'login' },
  { re: /^\/oauth\/consent$/, page: 'consent' },
  { re: /^\/login$/, page: 'login' },
  // iOS app sign-in handoff (SLA-1953): QR on a computer, or the in-app
  // Google/GitHub round-trip back to slashloop://pair.
  { re: /^\/app\/pair$/, page: 'app-pair' },
  { re: /^\/health$/, page: 'health' },
  { re: /^\/gallery$/, mod: gallery },
  { re: /^\/api\/gallery-data$/, mod: gallery, inject: { mode: 'data' } },
  { re: /^\/api\/showcase$/, mod: showcase },
  { re: /^\/api\/showcase\/own$/, mod: showcaseOwn },
  { re: /^\/api\/billing(?:\/([^/]+?))?$/, mod: billing, inject: { action: '$1' } },
  // sources — specific actions before the generic /:id capture.
  { re: /^\/api\/sources\/suggest\/verify$/, mod: sources, inject: { action: 'suggest-verify' } },
  { re: /^\/api\/sources\/suggest\/dismiss$/, mod: sources, inject: { action: 'suggest-dismiss' } },
  { re: /^\/api\/sources\/discover\/mine$/, mod: sources, inject: { action: 'discover-mine' } },
  { re: /^\/api\/sources\/discover$/, mod: sources, inject: { action: 'discover' } },
  { re: /^\/api\/sources\/suggest$/, mod: sources, inject: { action: 'suggest' } },
  { re: /^\/api\/sources$/, mod: sources },
  { re: /^\/api\/sources(?:\/([^/]+?))\/refresh$/, mod: sources, inject: { id: '$1', action: 'refresh' } },
  { re: /^\/api\/sources(?:\/([^/]+?))$/, mod: sources, inject: { id: '$1' } },
  // workspaces / studio.
  { re: /^\/api\/studio\/retro$/, mod: workspaces, inject: { resource: 'retro' } },
  { re: /^\/api\/studio\/benchmark$/, mod: workspaces, inject: { resource: 'benchmark' } },
  // Team roster before the generic /:id capture.
  { re: /^\/api\/workspaces(?:\/([^/]+?))\/members$/, mod: workspaces, inject: { id: '$1', resource: 'members' } },
  { re: /^\/api\/workspaces(?:\/([^/]+?))\/public-link$/, mod: workspaces, inject: { id: '$1', resource: 'public-link' } },
  { re: /^\/api\/workspaces$/, mod: workspaces },
  { re: /^\/api\/workspaces(?:\/([^/]+?))$/, mod: workspaces, inject: { id: '$1' } },
  { re: /^\/api\/experiments(?:\/.*)?$/, mod: experiments },
  // videos.
  { re: /^\/api\/videos(?:\/([^/]+?))\/analyze$/, mod: videos, inject: { id: '$1', action: 'analyze' } },
  { re: /^\/api\/videos(?:\/([^/]+?))\/fetch$/, mod: videos, inject: { id: '$1', action: 'fetch' } },
  { re: /^\/api\/videos(?:\/([^/]+?))\/recreate$/, mod: videos, inject: { id: '$1', action: 'recreate' } },
  { re: /^\/api\/videos(?:\/([^/]+?))$/, mod: videos, inject: { id: '$1' } },
  // crons / internals.
  { re: /^\/api\/cron\/media-retention$/, mod: cronRetention },
  { re: /^\/api\/cron\/digest$/, mod: cronDigest },
  { re: /^\/api\/cron\/social$/, mod: cronSocial },
  // Social post scheduler (src/social/, docs/postiz-reuse-research.md).
  // The callback keeps the provider in ?callback= (regex capture injected as
  // a query param) because the registered redirect URL is
  // /api/social/callback/<provider> while the module dispatches by method.
  { re: /^\/api\/social\/integrations$/, mod: socialIntegrations },
  { re: /^\/api\/social\/upload$/, mod: socialUpload },
  // One-time raw-body upload URL minted by the create_social_upload MCP tool.
  { re: /^\/api\/social\/upload\/raw\/([A-Za-z0-9._-]+)$/, mod: socialUploadRaw, inject: { token: '$1' } },
  { re: /^\/api\/social\/callback\/([^/]+?)$/, mod: socialCallback, inject: { callback: '$1' } },
  { re: /^\/api\/social\/posts$/, mod: socialPosts },
  { re: /^\/api\/social\/comment-dm$/, mod: socialCommentDm },
  { re: /^\/api\/social\/stats$/, mod: socialStats },
  { re: /^\/api\/social\/stats\/day$/, mod: socialStatsDay },
  { re: /^\/api\/digest-settings$/, mod: digestSettings },
  { re: /^\/api\/attribution$/, mod: attribution },
  { re: /^\/api\/jobs\/video-recreate$/, mod: videoRecreateCron },
  { re: /^\/api\/stripe\/webhook$/, mod: stripeWebhook },
  // OAuth authorize completion (SLA-118): mints the provider grant after the
  // Supabase login round-trip and returns the client's redirect_uri target.
  { re: /^\/api\/oauth\/authorize\/complete$/, mod: oauthAuthorize },
  // iOS app (api/app-pair.ts): Supabase config + the sign-in pairing code.
  { re: /^\/api\/app\/config$/, mod: appPair },
  { re: /^\/api\/app\/pair$/, mod: appPair, inject: { action: 'mint' } },
  { re: /^\/api\/app\/pair\/redeem$/, mod: appPair, inject: { action: 'redeem' } },
  { re: /^\/api\/app\/apple$/, mod: appPair, inject: { action: 'apple' } },
  { re: /^\/api\/app\/account$/, mod: appPair },
  // Public tools lookup gate (src/cf/tools-lookup.ts): anonymous, Turnstile + limits inside.
  { re: /^\/api\/tools\/lookup$/, mod: toolsLookup },
  { re: /^\/api\/tools\/lookup\/[^/]+$/, mod: toolsLookup },
  { re: /^\/api\/tools\/internal\/result$/, mod: toolsLookup },
  // Creator pages (src/cf/tools-creators.ts): signed weekly refresh + public removal form.
  { re: /^\/api\/tools\/internal\/refresh$/, mod: toolsCreators },
  { re: /^\/api\/tools\/removal$/, mod: toolsCreators },
  // VPS-side atomic batch bridge (src/cf/internal.ts) — before the catch-all.
  { re: /^\/internal\/raw-batch$/, mod: internalRawBatch },
  // Binding-backed media (src/cf/media-routes.ts) — Workers-only routes.
  { re: /^\/thumbs\/.+$/, mod: mediaRoutes },
  { re: /^\/media\/.+$/, mod: mediaRoutes },
  { re: /^\/$/, page: 'health' },
  { re: /.*/, page: '404' },
];

async function dispatch(mod: HandlerModule, method: string, request: Request, env?: Env): Promise<Response> {
  const effective = method === 'HEAD' ? 'GET' : method;
  const handler = mod[effective];
  if (typeof handler !== 'function') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', Allow: Object.keys(mod).filter((k) => /^[A-Z]+$/.test(k)).join(', ') },
    });
  }
  // Never let a handler throw past the runtime: an uncaught throw becomes a
  // bare 500 with no CORS headers, which browsers misreport as a CORS
  // failure and the site renders as a hang with no Retry. Log it and answer
  // JSON with CORS so every failure is visible and retryable.
  try {
    return await (handler as (req: Request, env?: Env) => Promise<Response> | Response)(request, env);
  } catch (err) {
    const busy = (err as { name?: string }).name === 'DbBusyError';
    console.error(
      `[router] ${effective} ${new URL(request.url).pathname} threw: ${(err as Error).message}`,
    );
    return new Response(
      JSON.stringify({ error: busy ? 'isolate_busy' : 'internal_error' }),
      {
        status: busy ? 503 : 500,
        headers: {
          'Content-Type': 'application/json',
          ...(busy ? { 'Retry-After': '1' } : {}),
          ...corsHeaders(request),
        },
      },
    );
  }
}

/** Route one request. Returns undefined only for internal upgrade paths (none today). */
export async function route(request: Request, env?: Env): Promise<Response> {
  const url = new URL(request.url);
  for (const entry of ROUTES) {
    const match = entry.re.exec(url.pathname);
    if (!match) continue;

    if (entry.page) return servePage(entry.page, url);

    const mod = entry.mod!;
    if (entry.inject) {
      for (const [key, value] of Object.entries(entry.inject)) {
        // $N refers to the corresponding regex capture group. An optional
        // group that didn't participate (e.g. bare /api/billing with no
        // /<action> segment) must NOT clobber an ?action= the caller already
        // set — Vercel's rewrite only fires with the segment present, so the
        // bare path keeps its own query string there too.
        const resolved = value.startsWith('$') ? (match[Number(value.slice(1))] ?? '') : value;
        if (value.startsWith('$') && !resolved) continue;
        url.searchParams.set(key, resolved);
      }
      request = new Request(url.toString(), request);
    }
    return dispatch(mod, request.method, request, env);
  }
  return servePage('404', url); // unreachable — the last route matches everything
}
