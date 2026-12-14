// Signed playback URLs for the PRIVATE media bucket, served by the Worker.
//
// On Workers, private media is reached through the R2 binding (no S3 keys, so
// no presigned S3 URLs). Instead signUrl() in storage.ts mints a URL that
// authorises exactly one object path for a limited time, and GET /media/{path}
// (src/cf/media-routes.ts) verifies it and streams the object, Range requests
// included so <video> seeking works.
//
// Format: /media/{path}?exp={unix seconds}&sig={hex HMAC-SHA256}. This used to
// be a JWT in ?t=, but agent hosts (Paperclip's tool gateway) redact anything
// JWT-shaped from MCP results, so agents got `?t=***REDACTED***` and could not
// download the MP4 that get_video hands them (SLA-1910). A hex HMAC carries the
// same capability (one path, expiring) and survives those redactors. Legacy
// ?t= JWTs still verify until they expire.
//
// The signed message is domain-separated ("slashloop:media"), so a media
// signature can never be replayed against /gallery, and gallery tokens can
// never fetch media.

import { jwtVerify } from 'jose';

const AUDIENCE = 'slashloop:media';
const ISSUER = 'slashloop';

function secret(): Uint8Array | null {
  // Same server-only fallback chain as gallery-link.ts.
  const raw =
    process.env.MEDIA_SIGNING_SECRET
    || process.env.GALLERY_LINK_SECRET
    || process.env.SUPABASE_SECRET_KEY
    || process.env.CRON_SECRET;
  if (!raw) return null;
  return new TextEncoder().encode(raw);
}

async function hmacHex(key: Uint8Array, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

function signedMessage(path: string, exp: number): string {
  return `${AUDIENCE}\n${path}\n${exp}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Mint a short-lived URL to one private media object, or null when unsigned. */
export async function signMediaUrl(path: string, ttlSeconds: number, origin: string | null): Promise<string | null> {
  const key = secret();
  if (!key || !origin) return null;
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const sig = await hmacHex(key, signedMessage(path, exp));
  return `${origin}/media/${path}?exp=${exp}&sig=${sig}`;
}

/** True when the query authorises `path` right now (exp+sig, or a legacy ?t= JWT). */
export async function verifyMediaUrl(path: string, params: URLSearchParams): Promise<boolean> {
  const key = secret();
  if (!key || !path) return false;

  const sig = params.get('sig');
  const expRaw = params.get('exp');
  if (sig && expRaw) {
    if (!/^\d{1,12}$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const exp = Number(expRaw);
    if (exp < Math.floor(Date.now() / 1000)) return false;
    return constantTimeEqual(sig, await hmacHex(key, signedMessage(path, exp)));
  }

  return (await verifyLegacyMediaToken(key, params.get('t'))) === path;
}

async function verifyLegacyMediaToken(key: Uint8Array, token: string | null): Promise<string | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
    });
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}
