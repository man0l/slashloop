// SLA-1955: a reel posted by hand with a retyped caption, off its planned
// time, gets an "is this your post?" suggestion the user answers — but a post
// that went out a day ahead of a plan is another post, imported on its own; a
// post the user deleted on the platform reads "Deleted" on the calendar.
// Real store + migrations in an in-memory SQLite; only the platform calls are stubbed.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { setActiveClient } from '../store.js';
import { socialDiscoveryTick } from './discovery.js';
import { PostGoneError } from './errors.js';
import { socialMetricsTick } from './metrics.js';
import { groupRows } from './posting.js';
import { InstagramProvider } from './providers/instagram.js';
import { answerSuggestion, parseSuggestion, pickSuggestions } from './suggestions.js';
import { AI_MATCH_MODEL, aiMatchPrompt, parseAiMatch, setAiBinding } from './ai-match.js';
import type { RecentPost, SocialPostRow } from './types.js';

const NOW = 1_800_000_000;
const MIN = 60;
const H = 3600;
const D = 24 * H;
// The production case (sloane.satprep, 17 Dec): a reel posted by hand on the
// 17th, a different one planned "Post manually" for the 18th.
const PLANNED = 'this one was on the December SAT. 13 or −13? #sat #digitalsat #satmath';
const POSTED = 'This problem showed up on the December SAT. \n\n#satprep #sat';
let db: Database;

const migrations = ['0005_social_scheduler.sql', '0025_social_lanes.sql', '0026_social_post_metrics.sql', '0027_social_post_more_metrics.sql',
  '0029_social_insights_status.sql', '0031_social_post_metrics_daily.sql', '0032_social_default_board.sql', '0036_social_post_discovery.sql',
  '0039_social_post_deleted_and_suggestions.sql'];

function addIntegration(id: string, provider = 'instagram') {
  db.run(
    `INSERT INTO social_integrations (id, owner_id, provider, internal_id, profile, name, token, refresh_token, token_expires_at, refresh_needed, disabled, created_at, updated_at, discovery_cursor)
     VALUES (?, 'o', ?, ?, 'sloane.satprep', 'Sloane', 'tok', 'tok', ?, 0, 0, 0, 0, ?)`,
    [id, provider, id, NOW + 30 * D, NOW - 2 * D],
  );
}

function addPost(id: string, state: string, publishDate: number, opts: { releaseId?: string; group?: string; content?: string; integration?: string; publishedAt?: number; metricsNextAt?: number; syncedAt?: number } = {}) {
  db.run(
    `INSERT INTO social_posts (id, group_id, owner_id, integration_id, provider, state, publish_date, content, settings, release_id, published_at, metrics_next_at, metrics_synced_at, attempts, created_at, updated_at)
     VALUES (?, ?, 'o', ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 0, 0, 0)`,
    [id, opts.group ?? `g-${id}`, opts.integration ?? 'ig', opts.integration === 'yt' ? 'youtube' : 'instagram', state, publishDate, opts.content ?? PLANNED,
      opts.releaseId ?? null, opts.publishedAt ?? null, opts.metricsNextAt ?? null, opts.syncedAt ?? null],
  );
}

const ig = (id: string, publishedAt: number, text: string): RecentPost => ({ id, permalink: `https://www.instagram.com/reel/${id.toUpperCase()}/`, publishedAt, text });
const row = (id: string) => db.query('SELECT * FROM social_posts WHERE id = ?').get(id) as SocialPostRow | null;
const calendarPost = (id: string) => groupRows(db.query('SELECT * FROM social_posts').all() as SocialPostRow[]).flatMap((g) => g.posts).find((p) => p.id === id);

async function discover(listing: RecentPost[]) {
  const list = spyOn(InstagramProvider.prototype, 'recentPosts').mockResolvedValue(listing);
  try {
    return await socialDiscoveryTick({}, { nowSeconds: NOW });
  } finally {
    list.mockRestore();
  }
}

beforeEach(() => {
  db = new Database(':memory:');
  for (const f of migrations) db.exec(readFileSync(new URL(`../../prisma/d1-migrations/${f}`, import.meta.url), 'utf8'));
  setActiveClient({} as never, async (statements) => statements.map((st) => db.query(st.sql).all(...((st.params ?? []) as never[])) as unknown[]));
  addIntegration('ig');
});
afterEach(() => {
  db.close();
  setAiBinding(undefined);
});

describe('"is this your post?" suggestions', () => {
  test('a post that went out a day before a planned row is imported on its own, not suggested for it', async () => {
    addPost('manual', 'MANUAL', NOW + 26 * H, { group: 'g-plan' });
    // A candidate filed before this rule is cleared too.
    db.run("UPDATE social_posts SET suggestion = ? WHERE id = 'manual'", [JSON.stringify({ candidate: { releaseId: 'hand', url: 'u', publishedAt: NOW - 30 * MIN, text: POSTED }, rejected: [] })]);
    const report = await discover([ig('hand', NOW - 30 * MIN, POSTED)]);
    expect(report).toMatchObject({ imported: 1, matched: 0, suggested: 0 });
    expect(row('manual')).toMatchObject({ state: 'MANUAL', suggestion: null });
    expect(calendarPost('manual')!.suggestion).toBeUndefined();
    expect(db.query("SELECT release_id, settings FROM social_posts WHERE id != 'manual'").all()).toEqual([{ release_id: 'hand', settings: '{"discovered":true}' }]);

    // Within SUGGEST_EARLY of the planned time it is offered.
    db.run("UPDATE social_posts SET publish_date = ? WHERE id = 'manual'", [NOW + 5 * H]);
    db.run("UPDATE social_integrations SET discovery_next_at = NULL WHERE id = 'ig'");
    expect(await discover([ig('hand', NOW - 30 * MIN, POSTED)])).toMatchObject({ imported: 0, suggested: 1 });
  });

  test('a retyped caption posted hours late is suggested, and Yes links it (adopting the import)', async () => {
    // Past the lookup's own time-only window (NEAR_AFTER), which would link it outright.
    addPost('manual', 'MANUAL', NOW - 14 * H, { group: 'g-plan' });
    const report = await discover([ig('hand', NOW - 30 * MIN, POSTED), ig('older', NOW - 5 * D, 'Careful this SAT question is a trap #satprep #sat #math')]);
    // Not a sure match: imported on its own, and suggested for the planned row.
    expect(report).toMatchObject({ imported: 1, matched: 0, suggested: 1 });
    expect(row('manual')!.state).toBe('MANUAL');
    expect(calendarPost('manual')!.suggestion).toEqual({ url: 'https://www.instagram.com/reel/HAND/', publishedAt: NOW - 30 * MIN, text: POSTED });

    const answer = await answerSuggestion(['o'], 'manual', true, NOW);
    expect(answer).toMatchObject({ ok: true, accepted: true, releaseUrl: 'https://www.instagram.com/reel/HAND/' });
    // One row for the post, in the planned group, metrics history kept.
    const linked = db.query("SELECT id, group_id, state, release_id FROM social_posts WHERE integration_id = 'ig'").all();
    expect(linked).toEqual([{ id: (answer as { postId: string }).postId, group_id: 'g-plan', state: 'PUBLISHED', release_id: 'hand' }]);
    expect(row('manual')).toBeNull();
  });

  test('Yes on a post not imported yet promotes the MANUAL row itself', async () => {
    addPost('manual', 'MANUAL', NOW - 3 * H);
    db.run("UPDATE social_posts SET suggestion = ? WHERE id = 'manual'", [JSON.stringify({ candidate: { releaseId: 'hand', url: 'https://www.instagram.com/reel/HAND/', publishedAt: NOW - H, text: POSTED }, rejected: [] })]);
    expect(await answerSuggestion(['o'], 'manual', true, NOW)).toEqual({ ok: true, accepted: true, postId: 'manual', releaseUrl: 'https://www.instagram.com/reel/HAND/' });
    expect(row('manual')).toMatchObject({ state: 'PUBLISHED', release_id: 'hand', published_at: NOW - H, metrics_next_at: NOW });
    expect(calendarPost('manual')!.suggestion).toBeUndefined();
  });

  test('No rules the post out for good; another one may be suggested next run', async () => {
    addPost('manual', 'MANUAL', NOW - 30 * H);
    // Both outside the lookup's own time-only window (it would link a lone post near the planned time).
    const listing = [ig('wrong', NOW - 5 * H, POSTED), ig('right', NOW - 15 * H, 'totally different words here')];
    await discover(listing);
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('wrong');

    expect(await answerSuggestion(['o'], 'manual', false, NOW)).toMatchObject({ ok: true, accepted: false });
    expect(parseSuggestion(row('manual')!.suggestion)).toEqual({ candidate: null, rejected: ['wrong'] });
    expect(calendarPost('manual')!.suggestion).toBeUndefined();

    db.run("UPDATE social_integrations SET discovery_next_at = NULL WHERE id = 'ig'");
    await discover(listing);
    expect(parseSuggestion(row('manual')!.suggestion)).toMatchObject({ candidate: { releaseId: 'right' }, rejected: ['wrong'] });
  });

  test('a post another row holds is never suggested, and Yes on one taken meanwhile is refused', async () => {
    addPost('manual', 'MANUAL', NOW - 2 * H);
    addPost('engine', 'PUBLISHED', NOW - 2 * H, { releaseId: 'held', publishedAt: NOW - 2 * H });
    await discover([ig('held', NOW - 2 * H, PLANNED)]);
    expect(row('manual')!.suggestion).toBeNull();

    db.run("UPDATE social_posts SET suggestion = ? WHERE id = 'manual'", [JSON.stringify({ candidate: { releaseId: 'held', url: 'u', publishedAt: NOW - 2 * H, text: '' }, rejected: [] })]);
    expect(await answerSuggestion(['o'], 'manual', true, NOW)).toEqual({ ok: false, error: 'taken' });
    expect(row('manual')!.state).toBe('MANUAL');
    expect(await answerSuggestion(['o'], 'manual', true, NOW)).toEqual({ ok: false, error: 'no_suggestion' });
    expect(await answerSuggestion(['someone-else'], 'manual', true, NOW)).toEqual({ ok: false, error: 'not_found' });
  });

  test('rows with a pasted link and posts far from the planned time get no suggestion', async () => {
    addPost('linked', 'MANUAL', NOW - 2 * H);
    db.run("UPDATE social_posts SET release_url = 'https://www.instagram.com/reel/ELSEWHERE/' WHERE id = 'linked'");
    addPost('far', 'MANUAL', NOW - 10 * D, { content: 'an unrelated caption about geometry' });
    await discover([ig('p1', NOW - H, POSTED)]);
    expect(row('linked')!.suggestion).toBeNull();
    expect(row('far')!.suggestion).toBeNull();
  });
});

// A Workers AI stand-in: names the candidate whose line contains `pick`.
function fakeAi(pick: string | null, opts: { fail?: boolean; confidence?: string } = {}) {
  const prompts: string[] = [];
  setAiBinding({
    run: async (model, inputs) => {
      expect(model).toBe(AI_MATCH_MODEL);
      const prompt = (inputs.messages as Array<{ content: string }>)[1]!.content;
      prompts.push(prompt);
      if (opts.fail) throw new Error('3040: capacity');
      const lines = prompt.split('\n').filter((l) => /^\d+\. /.test(l));
      const i = pick ? lines.findIndex((l) => l.includes(pick)) : -1;
      return { response: { match: i >= 0 ? i + 1 : null, confidence: opts.confidence ?? 'high' } };
    },
  });
  return prompts;
}

describe('Workers AI judge', () => {
  // Shares more words with the planned caption than the real post does.
  const DECOY = 'Careful: this SAT question is a trap #sat #satmath';
  const REAL = 'The answer is 13, not −13. Hardest one from last weekend';
  const listing = () => [ig('decoy', NOW - 30 * MIN, DECOY), ig('real', NOW - 3 * H, REAL)];
  const redo = () => db.run("UPDATE social_integrations SET discovery_next_at = NULL WHERE id = 'ig'");

  test('the model\'s pick outranks word overlap; without the binding words decide', async () => {
    addPost('manual', 'MANUAL', NOW - 4 * H);
    await discover(listing());
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('decoy');

    const prompts = fakeAi(REAL);
    redo();
    await discover(listing());
    expect(parseSuggestion(row('manual')!.suggestion)).toMatchObject({ candidate: { releaseId: 'real' }, ai: { pick: 'real' } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`Caption: ${PLANNED}`);
  });

  test('a verdict is reused while the candidates stay the same, asked again when they change', async () => {
    addPost('manual', 'MANUAL', NOW - 4 * H);
    const prompts = fakeAi(REAL);
    await discover(listing());
    redo();
    await discover(listing());
    expect(prompts).toHaveLength(1);
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('real');

    redo();
    await discover([...listing(), ig('newer', NOW - 15 * MIN, 'desmos trick')]);
    expect(prompts).toHaveLength(2);
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('real');
  });

  test('a post the user said No to is not shown to the model again, and its pick is dropped', async () => {
    addPost('manual', 'MANUAL', NOW - 4 * H);
    const prompts = fakeAi(REAL);
    await discover(listing());
    await answerSuggestion(['o'], 'manual', false, NOW);
    redo();
    await discover(listing());
    expect(prompts[1]).not.toContain(REAL);
    expect(parseSuggestion(row('manual')!.suggestion)).toMatchObject({ candidate: { releaseId: 'decoy' }, rejected: ['real'] });
  });

  test('"none" or a low-confidence answer leaves word scoring in charge; a failed call is retried next run', async () => {
    addPost('manual', 'MANUAL', NOW - 4 * H);
    fakeAi(null);
    await discover(listing());
    expect(parseSuggestion(row('manual')!.suggestion)).toMatchObject({ candidate: { releaseId: 'decoy' }, ai: { pick: null } });

    db.run("UPDATE social_posts SET suggestion = NULL WHERE id = 'manual'");
    fakeAi(REAL, { confidence: 'low' });
    redo();
    await discover(listing());
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('decoy');

    db.run("UPDATE social_posts SET suggestion = NULL WHERE id = 'manual'");
    const failed = fakeAi(REAL, { fail: true });
    redo();
    await discover(listing());
    expect(failed).toHaveLength(1);
    expect(parseSuggestion(row('manual')!.suggestion)).toEqual({ candidate: expect.objectContaining({ releaseId: 'decoy' }), rejected: [] });
    const retried = fakeAi(REAL);
    redo();
    await discover(listing());
    expect(retried).toHaveLength(1);
    expect(parseSuggestion(row('manual')!.suggestion).candidate?.releaseId).toBe('real');
  });

  test('prompt carries the planned time and each candidate\'s offset; the answer is read defensively', () => {
    const prompt = aiMatchPrompt({ provider: 'instagram', publish_date: NOW, content: 'planned  words' }, [
      ig('a', NOW - 26 * H, 'first'),
      { ...ig('b', NOW, 'desc'), title: 'yt title' },
    ]);
    expect(prompt).toContain('Caption: planned words');
    expect(prompt).toContain('1. Published ');
    expect(prompt).toContain('(26h before planned): first');
    expect(prompt).toContain('(at the planned hour): yt title — desc');
    expect(parseAiMatch({ response: { match: 2, confidence: 'medium' } }, 2)).toBe(1);
    expect(parseAiMatch({ response: '```json\n{"match": 1, "confidence": "high"}\n```' }, 2)).toBe(0);
    expect(parseAiMatch({ response: { match: 3, confidence: 'high' } }, 2)).toBeNull();
    expect(parseAiMatch({ response: { match: 1, confidence: 'low' } }, 2)).toBeNull();
    expect(parseAiMatch({ response: 'not json' }, 2)).toBeNull();
    expect(parseAiMatch(null, 2)).toBeNull();
  });
});

describe('pickSuggestions', () => {
  const pending = (id: string, publishDate: number, content: string, group = `g-${id}`) => ({ id, group_id: group, publish_date: publishDate, content, suggestion: null }) as SocialPostRow;
  const none = { held: new Set<string>(), discovered: new Map<string, string>() };

  test('two planned posts, two hand-made posts: each row gets its own, by words first', () => {
    const picks = pickSuggestions({
      pending: [pending('a', NOW, 'it is not 40%. so what is it? #satprep #sat #satmath'), pending('b', NOW, '25 or 45? no calculator #satprep #sat #satmath')],
      recent: [ig('pa', NOW + H, 'no calculator allowed: 25 or 45?'), ig('pb', NOW + 2 * H, 'not 40% — so what is it?')],
      ids: none,
      siblings: new Map(),
    });
    expect(picks.get('a')?.id).toBe('pb');
    expect(picks.get('b')?.id).toBe('pa');
  });

  test('a caption with nothing in common is still suggested when the same group went out elsewhere at that moment', () => {
    const row = pending('ig-row', NOW - 3 * H, 'planned words', 'g');
    const recent = [ig('cross', NOW, 'completely new caption'), ig('other', NOW - 4 * H, 'another post')];
    expect(pickSuggestions({ pending: [row], recent, ids: none, siblings: new Map() }).get('ig-row')).toBeNull();
    expect(pickSuggestions({ pending: [row], recent, ids: none, siblings: new Map([['g', [NOW + 4 * MIN]]]) }).get('ig-row')?.id).toBe('cross');
  });

  test('the only post within a day of the planned time is suggested even with a new caption', () => {
    const picks = pickSuggestions({ pending: [pending('r', NOW, 'planned caption words')], recent: [ig('only', NOW + 5 * H, 'fresh text')], ids: none, siblings: new Map() });
    expect(picks.get('r')?.id).toBe('only');
  });
});

describe('deleted posts', () => {
  test('a post deleted on the platform is stamped deleted_at and shows as deleted; the row stays', async () => {
    addPost('flop', 'PUBLISHED', NOW - 20 * H, { releaseId: 'flop', publishedAt: NOW - 20 * H, metricsNextAt: NOW - MIN, syncedAt: NOW - 2 * H });
    db.run("UPDATE social_posts SET views = 140 WHERE id = 'flop'");
    const fetchMetrics = spyOn(InstagramProvider.prototype, 'fetchMetrics').mockRejectedValue(new PostGoneError('gone'));
    try {
      await socialMetricsTick({}, { nowSeconds: NOW });
      expect(row('flop')).toMatchObject({ deleted_at: null, metrics_next_at: NOW + H });
      await socialMetricsTick({}, { nowSeconds: NOW + H });
    } finally {
      fetchMetrics.mockRestore();
    }
    expect(row('flop')).toMatchObject({ state: 'PUBLISHED', deleted_at: NOW + H, views: 140, metrics_next_at: null });
    expect(calendarPost('flop')).toMatchObject({ deleted: true, deletedAt: NOW + H, state: 'PUBLISHED' });
  });

  test('a listed account post missing from the listing gets its metrics read moved up; listed and fresh-read ones wait', async () => {
    addPost('missing', 'PUBLISHED', NOW - 30 * H, { releaseId: 'missing', publishedAt: NOW - 30 * H, metricsNextAt: NOW + 50 * MIN, syncedAt: NOW - 3 * H });
    addPost('listed', 'PUBLISHED', NOW - 20 * H, { releaseId: 'listed', publishedAt: NOW - 20 * H, metricsNextAt: NOW + 50 * MIN, syncedAt: NOW - 3 * H });
    addPost('trial', 'PUBLISHED', NOW - 10 * H, { releaseId: 'trial', publishedAt: NOW - 10 * H, metricsNextAt: NOW + 50 * MIN, syncedAt: NOW - 30 * MIN });
    addPost('ancient', 'PUBLISHED', NOW - 9 * D, { releaseId: 'ancient', publishedAt: NOW - 9 * D, metricsNextAt: NOW + 5 * H, syncedAt: NOW - 20 * H });
    await discover([ig('listed', NOW - 20 * H, 'x'), ig('oldest', NOW - 2 * D, 'y')]);
    expect(row('missing')!.metrics_next_at).toBe(NOW);
    expect(row('listed')!.metrics_next_at).toBe(NOW + 50 * MIN);
    expect(row('trial')!.metrics_next_at).toBe(NOW + 50 * MIN);
    // Older than anything the listing shows: may just be past its page.
    expect(row('ancient')!.metrics_next_at).toBe(NOW + 5 * H);
  });
});
