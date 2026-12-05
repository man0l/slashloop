// POST /api/social/upload/raw/<token>: the one-time URL minted by the
// create_social_upload MCP tool. Real token signing; storage + KV injected.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { handleRawUpload, kvNonceStore, type NonceStore, type RawUploadDeps } from './social-upload-raw.js';
import { mintUploadToken } from '../src/social/upload-token.js';
import { MAX_VIDEO_BYTES, type StoredMedia } from '../src/social/media-upload.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
let savedSecret: string | undefined;
let used: Set<string>;
let stored: Array<{ bytes: number; type: string }>;

function memoryNonces(): NonceStore {
  return { isUsed: async (n) => used.has(n), markUsed: async (n) => void used.add(n) };
}

function deps(over: Partial<RawUploadDeps> = {}): RawUploadDeps {
  return {
    nonces: memoryNonces(),
    store: async (body, contentType): Promise<StoredMedia> => {
      stored.push({ bytes: body.byteLength, type: contentType });
      return { url: 'https://pub-x.r2.dev/social/1-ab.mp4', type: 'video', key: 'social/1-ab.mp4', sizeBytes: body.byteLength };
    },
    now: () => NOW,
    ...over,
  };
}

async function mint(contentType = 'video/mp4', sizeBytes = 16) {
  const m = await mintUploadToken({ ownerId: 'alice', contentType, sizeBytes }, NOW);
  return m!.token;
}

type Body = ConstructorParameters<typeof Request>[1] extends infer I ? (I extends { body?: infer B } ? B : never) : never;
const readJson = async (res: Response) => (await res.json()) as Record<string, unknown>;

function req(body: Body, contentType = 'video/mp4', headers: Record<string, string> = {}) {
  return new Request('https://api.test/api/social/upload/raw/x', { method: 'POST', body, headers: { 'content-type': contentType, ...headers } });
}

beforeEach(() => {
  savedSecret = process.env.MEDIA_SIGNING_SECRET;
  process.env.MEDIA_SIGNING_SECRET = 'test-upload-secret';
  used = new Set();
  stored = [];
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.MEDIA_SIGNING_SECRET;
  else process.env.MEDIA_SIGNING_SECRET = savedSecret;
});

describe('raw social upload route', () => {
  test('a good upload stores the bytes and returns the public URL', async () => {
    const res = await handleRawUpload(req(new Uint8Array(16)), await mint(), deps());
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ url: 'https://pub-x.r2.dev/social/1-ab.mp4', type: 'video', sizeBytes: 16 });
    expect(stored).toEqual([{ bytes: 16, type: 'video/mp4' }]);
  });

  test('an expired token is 401 expired_token', async () => {
    const token = await mint();
    const res = await handleRawUpload(req(new Uint8Array(16)), token, deps({ now: () => NOW + 16 * 60 * 1000 }));
    expect(res.status).toBe(401);
    expect((await readJson(res)).error).toBe('expired_token');
  });

  test('a forged or foreign token is 401 invalid_token', async () => {
    const token = await mint();
    process.env.MEDIA_SIGNING_SECRET = 'another-secret';
    const res = await handleRawUpload(req(new Uint8Array(16)), token, deps());
    expect(res.status).toBe(401);
    expect((await readJson(res)).error).toBe('invalid_token');
  });

  test('a reused token is 409', async () => {
    const token = await mint();
    expect((await handleRawUpload(req(new Uint8Array(16)), token, deps())).status).toBe(200);
    const again = await handleRawUpload(req(new Uint8Array(16)), token, deps());
    expect(again.status).toBe(409);
    expect((await readJson(again)).error).toBe('token_used');
    expect(stored).toHaveLength(1);
  });

  test('a wrong size is 400 and does not spend the token', async () => {
    const token = await mint();
    const res = await handleRawUpload(req(new Uint8Array(15)), token, deps());
    expect(res.status).toBe(400);
    expect(await readJson(res)).toMatchObject({ error: 'size_mismatch', expected: 16, received: 15 });
    expect((await handleRawUpload(req(new Uint8Array(16)), token, deps())).status).toBe(200);
  });

  test('a wrong content-type is 400', async () => {
    const res = await handleRawUpload(req(new Uint8Array(16), 'image/png'), await mint(), deps());
    expect(res.status).toBe(400);
    expect((await readJson(res)).error).toBe('type_mismatch');
    expect(stored).toHaveLength(0);
  });

  test('a body over the media limit is 413 (declared and streamed)', async () => {
    const token = await mint('video/mp4', MAX_VIDEO_BYTES);
    const declared = await handleRawUpload(req(new Uint8Array(4), 'video/mp4', { 'content-length': String(MAX_VIDEO_BYTES + 1) }), token, deps());
    expect(declared.status).toBe(413);

    // No content-length: the stream itself is cut off past the cap.
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_VIDEO_BYTES) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const streamed = await handleRawUpload(req(stream), token, deps());
    expect(streamed.status).toBe(413);
    expect(stored).toHaveLength(0);
  });

  test('503 without a nonce store (fails closed)', async () => {
    const res = await handleRawUpload(req(new Uint8Array(16)), await mint(), deps({ nonces: null }));
    expect(res.status).toBe(503);
  });

  test('kvNonceStore marks a nonce with a TTL', async () => {
    const kv = new Map<string, { v: string; ttl?: number }>();
    const store = kvNonceStore({
      get: async (k) => kv.get(k)?.v ?? null,
      put: async (k, v, o) => void kv.set(k, { v, ttl: o?.expirationTtl }),
    })!;
    expect(await store.isUsed('n1')).toBe(false);
    await store.markUsed('n1', 10);
    expect(await store.isUsed('n1')).toBe(true);
    expect(kv.get('social-upload:nonce:n1')!.ttl).toBe(60);
  });
});
