// Same-account Worker fetches through service bindings.
//
// A Worker cannot fetch another Worker of the same account over its
// workers.dev URL: Cloudflare answers `404 error code: 1042`, while the same
// URL is 200 from anywhere else (global_fetch_strictly_public does not lift
// it). Post media rendered by the reel-remotion Worker lives on exactly such a
// URL, so the metadata scrub and the byte-upload reads failed with a 404 that
// never reproduced from outside (SLA-1982).
//
// src/cf/env.ts registers each bound Worker by its script name; mediaFetch()
// routes `https://<script>.<subdomain>.workers.dev/…` through that binding and
// every other URL through the global fetch. Node/Bun runtimes register nothing
// and keep the plain fetch.

export interface ServiceFetcher {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

const globalForWorkers = globalThis as unknown as { __slashloopWorkerFetchers?: Map<string, ServiceFetcher> };

/** Register service bindings by Worker script name. Missing bindings are skipped. */
export function setWorkerFetchers(fetchers: Record<string, ServiceFetcher | undefined>): void {
  const map = new Map<string, ServiceFetcher>();
  for (const [name, fetcher] of Object.entries(fetchers)) {
    if (fetcher && typeof fetcher.fetch === 'function') map.set(name, fetcher);
  }
  globalForWorkers.__slashloopWorkerFetchers = map;
}

/** The binding that serves this URL, or null when the global fetch should. */
export function workerFetcherFor(url: string): ServiceFetcher | null {
  const fetchers = globalForWorkers.__slashloopWorkerFetchers;
  if (!fetchers || fetchers.size === 0) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host.endsWith('.workers.dev')) return null;
  // <script>.<account-subdomain>.workers.dev — exactly four labels.
  const labels = host.split('.');
  if (labels.length !== 4) return null;
  return fetchers.get(labels[0]) ?? null;
}

/** fetch() for media URLs: a bound same-account Worker goes through its binding. */
export function mediaFetch(url: string, init?: RequestInit): Promise<Response> {
  const fetcher = workerFetcherFor(url);
  return fetcher ? fetcher.fetch(url, init) : fetch(url, init);
}
