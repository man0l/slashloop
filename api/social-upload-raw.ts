// POST /api/social/upload/raw/<token> — raw-body upload for scheduler media.
//
// The second half of the create_social_upload MCP tool: an agent with a file on
// local disk gets a one-time URL from the tool and POSTs the bytes here with
// curl / PowerShell. No multipart, no CORS (the caller is not a browser), no
// Supabase token: the URL's signed token (src/social/upload-token.ts) is the
// whole credential, and it is good for one upload of the declared type and
// size within ~15 minutes.
//
// Storage is the web uploader's: storeSocialMedia() writes under social/ in
// THUMBS and returns the stable public URL (same public-unlisted trust model).
//
// Status codes: 200 stored · 400 type/size mismatch · 401 bad/expired token ·
// 409 token already used · 413 body over the media limit · 503 no nonce store.

import { UploadError, classifyMediaType, storeSocialMedia, type StoredMedia } from '../src/social/media-upload.js';
import { verifyUploadToken } from '../src/social/upload-token.js';

export interface NonceStore {
  isUsed(nonce: string): Promise<boolean>;
  markUsed(nonce: string, ttlSeconds: number): Promise<void>;
}

export interface RawUploadDeps {
  nonces: NonceStore | null;
  store: (body: Uint8Array, contentType: string) => Promise<StoredMedia>;
  now: () => number;
}

interface RawUploadEnv {
  OAUTH_KV?: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  };
}

const NONCE_PREFIX = 'social-upload:nonce:';

export function kvNonceStore(kv: RawUploadEnv['OAUTH_KV']): NonceStore | null {
  if (!kv) return null;
  return {
    isUsed: async (nonce) => (await kv.get(NONCE_PREFIX + nonce)) !== null,
    markUsed: (nonce, ttlSeconds) => kv.put(NONCE_PREFIX + nonce, '1', { expirationTtl: Math.max(60, ttlSeconds) }),
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const normType = (value: string | null): string => (value ?? '').split(';')[0]!.trim().toLowerCase();

type ReadResult = { ok: true; body: Uint8Array } | { ok: false; tooLarge: boolean; received: number };

/** Read the body, giving up as soon as it passes `limit` bytes. */
async function readCapped(request: Request, limit: number): Promise<ReadResult> {
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, body: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, tooLarge: true, received: total };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, body };
}

export async function handleRawUpload(request: Request, token: string, deps: RawUploadDeps): Promise<Response> {
  const now = deps.now();
  const verified = await verifyUploadToken(token, now);
  if (!verified.ok) {
    return json(401, {
      error: verified.error,
      message: verified.error === 'expired_token'
        ? 'This upload URL has expired. Call create_social_upload again for a new one.'
        : 'This upload URL is not valid.',
    });
  }
  const claims = verified.claims;
  const info = classifyMediaType(claims.contentType);
  if (!info) return json(400, { error: 'unsupported_type', type: claims.contentType });

  if (!deps.nonces) return json(503, { error: 'upload_unavailable', message: 'One-time upload URLs are not available on this deployment.' });
  if (await deps.nonces.isUsed(claims.nonce)) {
    return json(409, { error: 'token_used', message: 'This upload URL was already used. Call create_social_upload again for a new one.' });
  }

  const sentType = normType(request.headers.get('content-type'));
  if (sentType !== normType(claims.contentType)) {
    return json(400, { error: 'type_mismatch', message: `Send content-type: ${claims.contentType}.`, expected: claims.contentType, received: sentType || null });
  }

  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared)) {
    const n = Number(declared);
    if (n > info.maxBytes) return json(413, { error: 'too_large', maxBytes: info.maxBytes, sizeBytes: n });
    if (n !== claims.sizeBytes) return json(400, { error: 'size_mismatch', expected: claims.sizeBytes, received: n });
  }

  const read = await readCapped(request, info.maxBytes);
  if (!read.ok) return json(413, { error: 'too_large', maxBytes: info.maxBytes });
  if (read.body.byteLength !== claims.sizeBytes) {
    return json(400, { error: 'size_mismatch', expected: claims.sizeBytes, received: read.body.byteLength });
  }

  // Spend the nonce only once the body checked out, so a botched attempt
  // (wrong path, wrong header) can be retried with the same URL. A re-check
  // narrows the window two concurrent uploads could both pass.
  if (await deps.nonces.isUsed(claims.nonce)) return json(409, { error: 'token_used' });
  await deps.nonces.markUsed(claims.nonce, claims.exp - Math.floor(now / 1000) + 60);

  try {
    const stored = await deps.store(read.body, claims.contentType);
    console.log(`[social/upload/raw] owner=${claims.ownerId} key=${stored.key} bytes=${stored.sizeBytes}`);
    return json(200, { url: stored.url, type: stored.type, sizeBytes: stored.sizeBytes });
  } catch (err) {
    if (!(err instanceof UploadError)) throw err;
    if (err.code === 'unsupported_type') return json(400, { error: err.code, ...err.detail });
    if (err.code === 'too_large') return json(413, { error: err.code, ...err.detail });
    return json(500, { error: 'storage_failed' });
  }
}

export async function POST(request: Request, env?: RawUploadEnv): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  return handleRawUpload(request, token, {
    nonces: kvNonceStore(env?.OAUTH_KV),
    store: storeSocialMedia,
    now: () => Date.now(),
  });
}
