// Sign-up attribution (SLA-1916): sanitising what the browser reports and the
// "is this a fresh sign-up" rule. Pure so api/attribution.ts stays thin.

const clip = (v: unknown, max = 120): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export type AttributionInput = {
  source: string;
  medium: string;
  campaign: string;
  content: string;
  term: string;
  landingPath: string;
  referrer: string;
  ctaPath: string;
  ctaContent: string;
  touchedAt: Date;
};

/** A user counts as a fresh sign-up while they own no workspace, or their oldest one is younger than this. */
export const NEW_SIGNUP_WINDOW_MS = 24 * 3600 * 1000;

/** Returns null when the body carries nothing usable (no source or landing path). */
export function parseAttribution(raw: unknown, now = new Date()): AttributionInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  const landingPath = clip(b.landingPath, 200);
  const source = clip(b.source).toLowerCase();
  if (!source || !landingPath.startsWith('/')) return null;
  const touched = typeof b.touchedAt === 'string' ? new Date(b.touchedAt) : null;
  const sane = touched && !Number.isNaN(touched.getTime()) && touched.getTime() <= now.getTime() + 24 * 3600 * 1000;
  return {
    source,
    medium: clip(b.medium).toLowerCase(),
    campaign: clip(b.campaign),
    content: clip(b.content),
    term: clip(b.term),
    landingPath,
    // Host only, never a URL: strips anything a visitor could use to smuggle a path or query.
    referrer: clip(b.referrer).toLowerCase().split(/[/?#:]/)[0].replace(/[^a-z0-9.-]/g, ''),
    ctaPath: clip(b.ctaPath, 200),
    ctaContent: clip(b.ctaContent),
    touchedAt: sane ? touched : now,
  };
}

export function isFreshSignup(oldestWorkspaceCreatedAt: Date | null | undefined, now = new Date()): boolean {
  return !oldestWorkspaceCreatedAt || now.getTime() - oldestWorkspaceCreatedAt.getTime() < NEW_SIGNUP_WINDOW_MS;
}
