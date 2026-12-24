// Shared fetch layer for provider calls: bounded retries on transient
// failures, then classification into the error triad via the provider's
// handleErrors. Ported concept from Postiz's SocialAbstract.fetch, minus the
// undici dispatcher (Workers fetch needs no SSRF guard for outbound calls to
// public platform APIs) and minus Temporal heartbeat plumbing.

import { mediaFetch } from '../lib/worker-fetch.js';
import { BadBodyError, classifyHttpError, RefreshTokenError, ReconnectError, TransientProviderError } from './errors.js';

const MAX_RETRIES = 3;
const RETRY_BACKOFF_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Media URLs are user-influenced: only plain http(s) to public hosts, and
 *  never the worker's own origin (a self-fetch would loop). */
export function assertPublicHttpUrl(url: string, what = 'media'): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BadBodyError(`Invalid ${what} URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BadBodyError(`${what} URL must be http(s)`);
  }
  if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[::1\])/i.test(parsed.hostname)) {
    throw new BadBodyError(`${what} URL must be publicly reachable`);
  }
  return url;
}

export interface ProviderFetchOptions extends RequestInit {
  /** Provider-specific error classification, tried before the status-code fallback. */
  classify?: (body: string, status: number) => 'refresh-token' | 'reconnect' | 'bad-body' | 'retry' | undefined;
  /** Number of milliseconds to wait for the platform response. */
  timeoutMs?: number;
  /** Re-attempts on transient failures (default 3). 0 for a call that
   *  publishes: a timed-out publish may have gone live, and a re-send would
   *  post it twice. */
  maxRetries?: number;
  /** Overridden in tests; production sleeps RETRY_BACKOFF_MS. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * fetch() that only ever resolves with a 2xx response. Non-2xx bodies are
 * classified (provider hook → status fallback) and thrown as the matching
 * error-triad type; 'retry' classifications back off and re-attempt up to
 * MAX_RETRIES before surfacing as BadBodyError.
 */
export async function providerFetch(url: string, options: ProviderFetchOptions = {}): Promise<Response> {
  const { classify, timeoutMs = DEFAULT_TIMEOUT_MS, maxRetries = MAX_RETRIES, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ...init } = options;

  let lastStatus = 0;
  let lastBody = '{}';

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`provider timeout after ${timeoutMs}ms`)), timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: init.signal ?? ctrl.signal });
    } catch (err) {
      clearTimeout(timer);
      // Aborted by the caller (request teardown) — not transient, rethrow.
      if (init.signal?.aborted) throw err;
      if (attempt < maxRetries) {
        await sleep(RETRY_BACKOFF_MS);
        continue;
      }
      throw new TransientProviderError(`Network error talking to the platform: ${(err as Error).message}`);
    }
    clearTimeout(timer);

    if (response.ok) return response;

    lastStatus = response.status;
    lastBody = await response.text().catch(() => '{}');

    const kind = classify?.(lastBody, lastStatus) ?? classifyHttpError(lastStatus, lastBody);
    if (kind === 'retry' && attempt < maxRetries) {
      await sleep(RETRY_BACKOFF_MS);
      continue;
    }
    if (kind === 'retry') {
      throw new TransientProviderError(extractMessage(lastBody) || `Platform temporarily unavailable (${lastStatus})`, `HTTP ${lastStatus} ${lastBody.slice(0, 500)}`);
    }
    if (kind === 'refresh-token') throw new RefreshTokenError(undefined, `HTTP ${lastStatus} ${lastBody.slice(0, 500)}`);
    if (kind === 'reconnect') throw new ReconnectError(extractMessage(lastBody) || 'Please reconnect this account');
    throw new BadBodyError(extractMessage(lastBody) || `Platform request failed (${lastStatus})`, `HTTP ${lastStatus} ${lastBody.slice(0, 500)}`);
  }

  throw new BadBodyError(extractMessage(lastBody) || `Platform request failed (${lastStatus})`, `HTTP ${lastStatus} ${lastBody.slice(0, 500)}`);
}

/** Pull the most human-readable message out of the JSON error shapes the
 *  three platforms use (Meta {error:{message}}, TikTok {error:{...}},
 *  YouTube/Google {error:{message}} and {error_description}); falls back to a
 *  trimmed body snippet. */
export function extractMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, any>;
    return (
      parsed?.error?.message ??
      parsed?.error?.description ??
      (typeof parsed?.error === 'string' ? parsed.error : undefined) ??
      parsed?.error_description ??
      parsed?.message ??
      body.slice(0, 200)
    );
  } catch {
    return body.slice(0, 200) || undefined;
  }
}

/**
 * Ranged GET of one media byte range, streamed (never buffered whole).
 * Mirrors Postiz's guard: a store that ignores Range (200 + full file) would
 * silently corrupt a chunked upload at this offset, so anything but 206 is
 * an error.
 */
export async function fetchMediaRange(url: string, start: number, end: number): Promise<Response> {
  assertPublicHttpUrl(url);
  const response = await mediaFetch(url, {
    headers: { Range: `bytes=${start}-${end}`, 'accept-encoding': 'identity' },
  });
  if (response.status !== 206 || !response.body) {
    try {
      await response.body?.cancel();
    } catch {
      /* already closed */
    }
    throw new BadBodyError('The media storage did not return the requested byte range');
  }
  return response;
}

/** Total byte size of a media file (chunk-count math input). HEAD first; when
 *  that fails or carries no usable Content-Length (some hosts, Workers
 *  included, do not reliably send one on HEAD), a one-byte ranged GET, whose
 *  Content-Range states the total. Nothing exists on the platform yet at this
 *  point, so anything short of a definite 4xx is transient: the engine tries
 *  again on a later tick instead of failing the post. */
export async function fetchMediaSize(url: string): Promise<number> {
  assertPublicHttpUrl(url);
  const head = await probeMedia(url, { method: 'HEAD' });
  if (head.size) return head.size;
  const ranged = await probeMedia(url, { headers: { Range: 'bytes=0-0' } });
  if (ranged.size) {
    console.warn(`[social] media size for ${url} came from a ranged GET (HEAD: ${head.outcome})`);
    return ranged.size;
  }

  const detail = `${url} HEAD: ${head.outcome}; GET: ${ranged.outcome}`;
  const { status } = ranged;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    throw new BadBodyError(`Could not read the media file (HTTP ${status}). Check that its URL is still public`, detail);
  }
  throw new TransientProviderError(`Could not determine the media size for upload (HEAD: ${head.outcome}; GET: ${ranged.outcome})`, detail);
}

async function probeMedia(url: string, init: RequestInit): Promise<{ size?: number; status: number; outcome: string }> {
  let response: Response;
  try {
    response = await mediaFetch(url, { ...init, headers: { ...init.headers, 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  } catch (err) {
    return { status: 0, outcome: (err as Error).message };
  }
  await response.body?.cancel().catch(() => undefined);
  const { status } = response;
  if (!response.ok) return { status, outcome: `HTTP ${status}` };
  // On a 206 Content-Length is the length of the part, never the total.
  const total = status === 206 ? response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1] : response.headers.get('content-length');
  const size = Number(total);
  return Number.isSafeInteger(size) && size > 0 ? { size, status, outcome: 'ok' } : { status, outcome: `HTTP ${status} without a size` };
}
