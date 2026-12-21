import { describe, expect, test } from 'bun:test';
import { presentLog, presentRule } from './social-comment-dm.js';

const rule = {
  id: 'r1', owner_id: 'u1', integration_id: 'i1', enabled: 1, keywords: '["app"]', message: 'Here you go',
  enabled_at: 100, next_at: 0, last_run_at: 200, last_error: null, created_at: 100, updated_at: 100,
};

describe('comment-dm presenters', () => {
  test('no rule → null', () => {
    expect(presentRule(undefined)).toBeNull();
  });

  test('rule fields, with the reconnect flag only for a missing permission', () => {
    expect(presentRule(rule)).toEqual({
      enabled: true, message: 'Here you go', keywords: ['app'], answersCommentsSince: 100, lastCheckedAt: 200, lastError: null, needsCommentAccess: false,
    });
    expect(presentRule({ ...rule, last_error: 'missing_permission: reconnect' })?.needsCommentAccess).toBe(true);
    expect(presentRule({ ...rule, last_error: 'read failed: timeout' })?.needsCommentAccess).toBe(false);
  });

  test('log rows', () => {
    expect(presentLog([{ integration_id: 'i1', comment_id: 'c1', media_id: 'm1', commenter: 'ann', comment_text: 'app', status: 'sent', error: null, created_at: 1, updated_at: 2 }]))
      .toEqual([{ commentId: 'c1', commenter: 'ann', comment: 'app', status: 'sent', error: null, at: 2 }]);
  });
});
