import { describe, expect, test } from 'bun:test';
import { BadBodyError, TransientProviderError } from './errors.js';
import {
  MAX_DMS_PER_RUN,
  MISSING_PERMISSION_MESSAGE,
  REPLY_WINDOW_SECONDS,
  RULE_INTERVAL_SECONDS,
  matchesKeywords,
  normalizeKeywords,
  parseKeywords,
  socialCommentDmTick,
  type CommentDmDeps,
  type DueCommentDmRule,
} from './comment-dm.js';
import { COMMENT_DM_SCOPES, InstagramProvider, type InstagramComment } from './providers/instagram.js';

const NOW = 1_800_000_000;

function rule(over: Partial<DueCommentDmRule> = {}): DueCommentDmRule {
  return {
    id: 'rule-1',
    owner_id: 'u1',
    integration_id: 'int-1',
    enabled: 1,
    keywords: '["app"]',
    message: 'Here is the app: https://example.com',
    enabled_at: NOW - 3600,
    next_at: 0,
    last_run_at: null,
    last_error: null,
    created_at: NOW - 3600,
    updated_at: NOW - 3600,
    token: 'tok',
    internal_id: 'ig-self',
    profile: 'me',
    ...over,
  };
}

function comment(id: string, text: string, over: Partial<InstagramComment> = {}): InstagramComment {
  return { id, mediaId: 'm1', text, createdAt: NOW - 60, username: `user_${id}`, fromId: `from_${id}`, ...over };
}

/** In-memory deps: a fake account with the given comments and a log table. */
function harness(opts: { rules?: DueCommentDmRule[]; comments?: InstagramComment[]; send?: (commentId: string) => Promise<string>; read?: () => Promise<void> } = {}) {
  const log = new Map<string, string>();
  const sent: Array<{ commentId: string; text: string; igUserId: string }> = [];
  const runs: Array<{ ruleId: string; nextAt: number; error: string | null }> = [];
  const deps: CommentDmDeps = {
    dueRules: async () => opts.rules ?? [rule()],
    instagram: () => ({
      recentMedia: async () => {
        await opts.read?.();
        return [{ id: 'm1', publishedAt: NOW - 86400 }];
      },
      mediaComments: async () => opts.comments ?? [],
      sendPrivateReply: async (_token, igUserId, commentId, text) => {
        sent.push({ commentId, text, igUserId });
        return opts.send ? opts.send(commentId) : `msg-${commentId}`;
      },
    }),
    handledIds: async (_i, ids) => new Set(ids.filter((id) => log.has(id))),
    claim: async (_i, c, status) => {
      if (log.has(c.id)) return false;
      log.set(c.id, status);
      return true;
    },
    finish: async (_i, id, status) => {
      log.set(id, status);
    },
    release: async (_i, id) => {
      if (log.get(id) === 'sending') log.delete(id);
    },
    markRun: async (ruleId, nextAt, error) => {
      runs.push({ ruleId, nextAt, error });
    },
  };
  return { deps, log, sent, runs };
}

describe('keyword matching', () => {
  test('no keywords matches every comment', () => {
    expect(matchesKeywords('nice post', [])).toBe(true);
  });

  test('whole word, any case, with punctuation and emoji around it', () => {
    expect(matchesKeywords('APP please!', ['app'])).toBe(true);
    expect(matchesKeywords('🔥app🔥', ['app'])).toBe(true);
    expect(matchesKeywords('so happy', ['app'])).toBe(false);
    expect(matchesKeywords('apps', ['app'])).toBe(false);
  });

  test('non-Latin keywords', () => {
    expect(matchesKeywords('Искам линк', ['линк'])).toBe(true);
  });

  test('keywords are normalized and stored lists parse defensively', () => {
    expect(normalizeKeywords([' App ', 'app', '', 'LINK'])).toEqual(['app', 'link']);
    expect(parseKeywords('["App", 3, "link"]')).toEqual(['app', 'link']);
    expect(parseKeywords('not json')).toEqual([]);
    expect(parseKeywords(null)).toEqual([]);
  });
});

describe('socialCommentDmTick', () => {
  test('DMs a matching comment once and skips the rest', async () => {
    const h = harness({ comments: [comment('c1', 'APP pls'), comment('c2', 'great video')] });
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(report).toEqual({ due: 1, sent: 1, failed: 0, skipped: 1, errors: 0 });
    expect(h.sent).toEqual([{ commentId: 'c1', text: 'Here is the app: https://example.com', igUserId: 'ig-self' }]);
    expect(h.log.get('c1')).toBe('sent');
    expect(h.log.get('c2')).toBe('skipped');
    expect(h.runs).toEqual([{ ruleId: 'rule-1', nextAt: NOW + RULE_INTERVAL_SECONDS, error: null }]);

    // Second tick: nothing new is sent.
    const again = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(again.sent).toBe(0);
    expect(h.sent).toHaveLength(1);
  });

  test('ignores comments from before the rule, outside the reply window, and by the account itself', async () => {
    const h = harness({
      rules: [rule({ keywords: '[]', enabled_at: NOW - 30 * 86400 })],
      comments: [
        comment('old', 'app', { createdAt: NOW - REPLY_WINDOW_SECONDS - 10 }),
        comment('own-id', 'app', { fromId: 'ig-self' }),
        comment('own-name', 'app', { username: 'ME', fromId: null }),
        comment('ok', 'hello'),
      ],
    });
    await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(h.sent.map((s) => s.commentId)).toEqual(['ok']);

    const before = harness({ comments: [comment('pre', 'app', { createdAt: NOW - 7200 })] });
    await socialCommentDmTick({}, { nowSeconds: NOW, deps: before.deps });
    expect(before.sent).toEqual([]);
  });

  test('caps sends per run and comes back on the next tick', async () => {
    const comments = Array.from({ length: MAX_DMS_PER_RUN + 2 }, (_, i) => comment(`c${i}`, 'app', { createdAt: NOW - 100 + i }));
    const h = harness({ comments });
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(report.sent).toBe(MAX_DMS_PER_RUN);
    expect(h.sent.map((s) => s.commentId)).toEqual(comments.slice(0, MAX_DMS_PER_RUN).map((c) => c.id)); // oldest first
    expect(h.runs.at(-1)?.nextAt).toBe(NOW);
  });

  test('a refused send is logged as failed and not retried', async () => {
    const h = harness({ comments: [comment('c1', 'app')], send: async () => { throw new BadBodyError('The user cannot receive messages'); } });
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(report.failed).toBe(1);
    expect(h.log.get('c1')).toBe('failed');
    await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(h.sent).toHaveLength(1);
  });

  test('a transient send failure releases the claim so the next tick retries', async () => {
    let fail = true;
    const h = harness({
      comments: [comment('c1', 'app')],
      send: async (id) => {
        if (fail) throw new TransientProviderError('Network error talking to the platform: reset');
        return `msg-${id}`;
      },
    });
    await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(h.log.has('c1')).toBe(false);
    fail = false;
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(report.sent).toBe(1);
    expect(h.log.get('c1')).toBe('sent');
  });

  test('a missing permission stops the rule with a reconnect hint', async () => {
    const h = harness({
      comments: [comment('c1', 'app'), comment('c2', 'app')],
      send: async () => { throw new BadBodyError('(#10) Application does not have permission for this action'); },
    });
    await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(h.sent).toHaveLength(1);
    expect(h.runs.at(-1)).toEqual({ ruleId: 'rule-1', nextAt: NOW + 3600, error: MISSING_PERMISSION_MESSAGE });
  });

  test('a failed read backs the rule off without sending', async () => {
    const h = harness({ read: async () => { throw new BadBodyError('Unsupported get request', '{"error":{"code":200}}'); } });
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: h.deps });
    expect(report.errors).toBe(1);
    expect(h.runs).toEqual([{ ruleId: 'rule-1', nextAt: NOW + 3600, error: MISSING_PERMISSION_MESSAGE }]);
  });

  test('no due rules does no platform work', async () => {
    let touched = false;
    const h = harness({ rules: [] });
    const report = await socialCommentDmTick({}, { nowSeconds: NOW, deps: { ...h.deps, instagram: () => { touched = true; return h.deps.instagram(); } } });
    expect(report.due).toBe(0);
    expect(touched).toBe(false);
  });
});

describe('Instagram connect link for comment-to-DM', () => {
  test('the plain connect does not ask for comment or messaging access', async () => {
    const url = await new InstagramProvider().generateAuthUrl({ instagram: { clientId: 'cid', clientSecret: 's' } }, 'https://x/cb', 'st');
    for (const scope of COMMENT_DM_SCOPES) expect(new URL(url).searchParams.get('scope')).not.toContain(scope);
  });

  test('the comment-DM link adds both scopes to the usual ones', async () => {
    const url = await new InstagramProvider().generateAuthUrl({ instagram: { clientId: 'cid', clientSecret: 's' } }, 'https://x/cb', 'st', { extraScopes: COMMENT_DM_SCOPES });
    expect(new URL(url).searchParams.get('scope')?.split(',')).toEqual([
      'instagram_business_basic',
      'instagram_business_content_publish',
      'instagram_business_manage_insights',
      'instagram_business_manage_comments',
      'instagram_business_manage_messages',
    ]);
  });
});
