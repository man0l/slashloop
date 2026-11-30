// Counter parsing shared by the providers' fetchMetrics — platforms return
// counts as numbers or numeric strings (YouTube), and omit what they lack.

export function num(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/** Meta's ISO timestamps carry a colon-less offset ("…T10:00:00+0000"); unix
 *  seconds, or null when unparseable. */
export function metaTime(value: unknown): number | null {
  const ms = Date.parse(String(value ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
