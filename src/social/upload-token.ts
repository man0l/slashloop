// One-time upload URLs for scheduler media (create_social_upload MCP tool →
// POST /api/social/upload/raw/<token>, api/social-upload-raw.ts).
//
// The token is an HS256 JWT over {sub: ownerId, ct: contentType, size: bytes,
// jti: nonce, exp ≈ 15 min}, signed with the same server-only secret chain as
// the signed /media URLs (src/lib/media-url.ts). Audience-pinned, so a media or
// gallery token can never be replayed as an upload token and vice versa.
// Single use is enforced by the route (the jti goes into KV once spent).
//
// The agent only ever sees this URL: no Supabase token, no R2 keys.

import { SignJWT, errors, jwtVerify } from 'jose';
import { canonicalSiteUrl } from '../lib/cors.js';

const AUDIENCE = 'slashloop:social-upload';
const ISSUER = 'slashloop';
export const UPLOAD_TOKEN_TTL_SECONDS = 15 * 60;
export const RAW_UPLOAD_PATH = '/api/social/upload/raw';

function secret(): Uint8Array | null {
  // Same server-only fallback chain as media-url.ts / gallery-link.ts.
  const raw =
    process.env.MEDIA_SIGNING_SECRET
    || process.env.GALLERY_LINK_SECRET
    || process.env.SUPABASE_SECRET_KEY
    || process.env.CRON_SECRET;
  return raw ? new TextEncoder().encode(raw) : null;
}

/** Origin the raw-upload route is served on: this Worker's PUBLIC_URL (as signed /media URLs), else the site. */
export function uploadOrigin(): string {
  return (process.env.PUBLIC_URL || canonicalSiteUrl()).replace(/\/$/, '');
}

export interface UploadClaims {
  ownerId: string;
  contentType: string;
  sizeBytes: number;
  nonce: string;
  /** Epoch seconds. */
  exp: number;
}

export interface MintedUpload {
  token: string;
  uploadUrl: string;
  expiresAt: string;
}

/** Mint a one-time upload URL, or null when no signing secret is configured. */
export async function mintUploadToken(
  input: { ownerId: string; contentType: string; sizeBytes: number },
  nowMs = Date.now(),
): Promise<MintedUpload | null> {
  const key = secret();
  if (!key) return null;
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + UPLOAD_TOKEN_TTL_SECONDS;
  const token = await new SignJWT({ ct: input.contentType, size: input.sizeBytes })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(input.ownerId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setJti(crypto.randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(key);
  return {
    token,
    uploadUrl: `${uploadOrigin()}${RAW_UPLOAD_PATH}/${token}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export type VerifyResult = { ok: true; claims: UploadClaims } | { ok: false; error: 'invalid_token' | 'expired_token' };

export async function verifyUploadToken(token: string, nowMs = Date.now()): Promise<VerifyResult> {
  const key = secret();
  if (!key || !token) return { ok: false, error: 'invalid_token' };
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ['HS256'],
      currentDate: new Date(nowMs),
      requiredClaims: ['sub', 'jti', 'exp'],
    });
    const { sub, jti, exp, ct, size } = payload as typeof payload & { ct?: unknown; size?: unknown };
    if (!sub || !jti || typeof exp !== 'number' || typeof ct !== 'string' || typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
      return { ok: false, error: 'invalid_token' };
    }
    return { ok: true, claims: { ownerId: sub, contentType: ct, sizeBytes: size, nonce: jti, exp } };
  } catch (err) {
    return { ok: false, error: err instanceof errors.JWTExpired ? 'expired_token' : 'invalid_token' };
  }
}
