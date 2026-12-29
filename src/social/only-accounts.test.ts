// SLA-2003: an invited account (a teammate signed in with their own email)
// sees only the posts on accounts they connected when the phone app asks for
// ?accounts=mine. onlyAccounts narrows groups post by post and recomputes state.
import { describe, expect, test } from 'bun:test';
import { onlyAccounts, type CalendarGroup } from './posting.js';

function post(id: string, account: string, state: string): CalendarGroup['posts'][number] {
  return { id, provider: 'instagram', account: { id: account, name: null, profile: null, picture: null, lane: null }, state, releaseUrl: null, error: null };
}
function group(groupId: string, state: CalendarGroup['state'], posts: CalendarGroup['posts']): CalendarGroup {
  return { groupId, publishDate: 1, content: '', media: [], state, posts };
}

describe('onlyAccounts', () => {
  const mine = new Set(['ig-mine', 'tt-mine']);

  test('drops other accounts\' posts and the groups left empty', () => {
    const out = onlyAccounts(
      {
        groups: [
          group('shared', 'queued', [post('a', 'ig-mine', 'QUEUE'), post('b', 'ig-owner', 'QUEUE')]),
          group('owner-only', 'queued', [post('c', 'yt-owner', 'QUEUE')]),
        ],
        drafts: [group('d1', 'draft', [post('d', 'ig-owner', 'DRAFT')]), group('d2', 'draft', [post('e', 'tt-mine', 'DRAFT')])],
      },
      mine,
    );
    expect(out.groups.map((g) => [g.groupId, g.posts.map((p) => p.id)])).toEqual([['shared', ['a']]]);
    expect(out.drafts.map((g) => g.groupId)).toEqual(['d2']);
  });

  test('recomputes the group state from the posts it keeps', () => {
    const out = onlyAccounts({ groups: [group('g', 'error', [post('a', 'ig-mine', 'MANUAL'), post('b', 'ig-owner', 'ERROR')])], drafts: [] }, mine);
    expect(out.groups[0].state).toBe('posted_manually');
  });

  test('keeps extra reply fields', () => {
    const out = onlyAccounts({ groups: [], drafts: [], extra: 1 }, mine);
    expect(out.extra).toBe(1);
  });
});
