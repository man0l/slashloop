import { describe, expect, test } from 'bun:test';
import { isFreshSignup, NEW_SIGNUP_WINDOW_MS, parseAttribution } from './attribution.js';

const NOW = new Date('2026-12-14T12:00:00Z');

describe('parseAttribution', () => {
  test('normalises and clips a browser report', () => {
    const out = parseAttribution(
      {
        source: ' Google ', medium: 'Organic', campaign: 'c'.repeat(500), landingPath: '/tools/tiktok-scraper/',
        referrer: 'www.google.com/search?q=<x>', ctaPath: 'tiktok-scraper', ctaContent: 'track-creator',
        touchedAt: '2026-12-13T08:00:00Z',
      },
      NOW,
    )!;
    expect(out).toMatchObject({ source: 'google', medium: 'organic', landingPath: '/tools/tiktok-scraper/', ctaPath: 'tiktok-scraper', ctaContent: 'track-creator' });
    expect(out.campaign).toHaveLength(120);
    expect(out.referrer).toBe('www.google.com');
    expect(out.touchedAt.toISOString()).toBe('2026-12-13T08:00:00.000Z');
  });

  test('rejects bodies without a source or a rooted landing path', () => {
    expect(parseAttribution(null)).toBeNull();
    expect(parseAttribution({ source: 'x', landingPath: 'tools' })).toBeNull();
    expect(parseAttribution({ landingPath: '/' })).toBeNull();
  });

  test('replaces an implausible touch time with now', () => {
    expect(parseAttribution({ source: 'x', landingPath: '/', touchedAt: '2099-01-01T00:00:00Z' }, NOW)!.touchedAt).toEqual(NOW);
    expect(parseAttribution({ source: 'x', landingPath: '/', touchedAt: 'nope' }, NOW)!.touchedAt).toEqual(NOW);
  });
});

describe('isFreshSignup', () => {
  test('true with no workspace or a young one, false for an older account', () => {
    expect(isFreshSignup(null, NOW)).toBe(true);
    expect(isFreshSignup(new Date(NOW.getTime() - 3600_000), NOW)).toBe(true);
    expect(isFreshSignup(new Date(NOW.getTime() - NEW_SIGNUP_WINDOW_MS - 1), NOW)).toBe(false);
  });
});
