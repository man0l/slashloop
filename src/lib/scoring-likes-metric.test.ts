// Pure-function tests for the likes metric (SLA-1850): Instagram Reels that are
// only on the profile grid have no view count logged out. No db mock needed.
import { describe, expect, test } from 'bun:test';
import { computeSearchBatchBaseline, scoreVideo, viewsUnknown } from '../scoring.js';

describe('likes metric for Reels without a view count', () => {
  test('views 0 with likes > 0 on a Reel reads as views unknown, nothing else does', () => {
    expect(viewsUnknown({ platform: 'reels', views: 0, likes: 31108 })).toBe(true);
    expect(viewsUnknown({ platform: 'reels', views: 0, likes: 0 })).toBe(false);
    expect(viewsUnknown({ platform: 'reels', views: 447000, likes: 31108 })).toBe(false);
    expect(viewsUnknown({ platform: 'tiktok', views: 0, likes: 12 })).toBe(false);
  });

  test('a likes score says likes, and skips the follower-reach check', () => {
    const actual = scoreVideo('v', 31108, 2327, 'actual', 1000, 'likes');
    expect(actual.outlierScore).toBe(13.4);
    expect(actual.explanation).toBe(
      "🚀 OUTLIER — 31.1K likes vs. this creator's typical ~2.3K likes — 13.4x their normal performance",
    );
    // 31K likes against 1M followers would read as under-reach if it were views.
    const estimated = scoreVideo('v', 31108, 2327, 'estimated', 1_000_000, 'likes');
    expect(estimated.explanation).toStartWith('📊 Estimated score — 31.1K likes vs.');
  });

  test('views stay the default wording', () => {
    expect(scoreVideo('v', 5000, 1000, 'actual').explanation).toContain('5K views vs. this creator\'s typical ~1K —');
  });

  test('the source median takes a likes floor', () => {
    expect(computeSearchBatchBaseline([], 25)).toBe(25);
    expect(computeSearchBatchBaseline([3, 9, 40], 25)).toBe(25);
    expect(computeSearchBatchBaseline([100, 300, 900], 25)).toBe(300);
  });
});
