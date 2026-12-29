import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  COVER_URI_TEMPLATE,
  VIDEO_URI_TEMPLATE,
  coverResourceUri,
  resourceDomains,
  videoResourceUri,
} from './gallery.js';
import { renderGallery, type GalleryCard } from '../ui/gallery.js';
import { EDIT_MAX_CREDITS, editInstructions } from './experiments.js';
import { Create, CreateBriefRequest } from '../experiments/schema.js';

// ── env save/restore (media.test.ts pattern) ──────────────────────────────

const ENV_KEYS = [
  'R2_THUMB_PUBLIC_BASE',
  'R2_PUBLIC_BASE',
  'PUBLIC_URL',
  'SUPABASE_URL',
] as const;

const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// ── resource URIs ──────────────────────────────────────────────────────────

describe('cover/video resource URIs', () => {
  test('templates and concrete URIs agree on scheme + variable', () => {
    expect(COVER_URI_TEMPLATE).toBe('covers://slashloop/{videoId}');
    expect(VIDEO_URI_TEMPLATE).toBe('videos://slashloop/{videoId}');
    expect(coverResourceUri('vid-1')).toBe('covers://slashloop/vid-1');
    expect(videoResourceUri('vid-1')).toBe('videos://slashloop/vid-1');
  });
});

// ── resourceDomains ────────────────────────────────────────────────────────

describe('resourceDomains', () => {
  test('covers the R2 public base and the worker origin, deduped', () => {
    process.env.R2_THUMB_PUBLIC_BASE = 'https://pub-abc.r2.dev/';
    process.env.PUBLIC_URL = 'https://mcp.slashloop.dev';
    delete process.env.R2_PUBLIC_BASE;
    delete process.env.SUPABASE_URL;
    expect(resourceDomains()).toEqual(['https://pub-abc.r2.dev', 'https://mcp.slashloop.dev']);
  });

  test('empty env yields no declared origins (blob reads carry the page)', () => {
    for (const k of ENV_KEYS) delete process.env[k];
    expect(resourceDomains()).toEqual([]);
  });

  test('unparseable values are skipped, not fatal', () => {
    process.env.R2_THUMB_PUBLIC_BASE = 'not a url';
    process.env.PUBLIC_URL = 'https://mcp.slashloop.dev';
    delete process.env.SUPABASE_URL;
    expect(resourceDomains()).toEqual(['https://mcp.slashloop.dev']);
  });

  test('R2_PUBLIC_BASE fallback wins only when the thumb base is unset', () => {
    delete process.env.R2_THUMB_PUBLIC_BASE;
    process.env.R2_PUBLIC_BASE = 'https://fallback.example.com';
    process.env.PUBLIC_URL = 'https://mcp.slashloop.dev';
    // The file-level save/restore only snapshots env once: when the whole
    // suite runs, an EARLIER test file (loaded before this one) may leave
    // SUPABASE_URL set in this process — pin every input like the test above.
    delete process.env.SUPABASE_URL;
    expect(resourceDomains()).toEqual(['https://fallback.example.com', 'https://mcp.slashloop.dev']);
  });
});

// ── rendered app markup ────────────────────────────────────────────────────

function fakeCard(overrides: Partial<GalleryCard> = {}): GalleryCard {
  return {
    id: 'vid-1',
    index: 1,
    creatorHandle: 'maker',
    caption: 'hello',
    url: 'https://www.tiktok.com/@maker/video/1',
    thumbUrl: 'https://thumbs.example.com/w/vid-1.jpg',
    views: 1000,
    engagementRate: '5.0%',
    outlierScore: 7.5,
    durationSec: 30,
    postedAt: 1_700_000_000_000,
    analyzedBy: null,
    analyzedAt: null,
    mediaUrl: 'https://mcp.slashloop.dev/media/w/vid-1.mp4?t=tok',
    coverUri: 'covers://slashloop/vid-1',
    videoUri: 'videos://slashloop/vid-1',
    slideshowImages: [],
    recreationImages: [],
    isSlideshow: false,
    experimentEligible: false,
    fetchError: null,
    isSelf: false,
    keyMoments: [],
    ...overrides,
  };
}

describe('experiment selection', () => {
  test('a video with a finished Recreate deck is selectable for experiments', () => {
    const html = renderGallery(
      [fakeCard({
        isSlideshow: false,
        experimentEligible: true,
        recreationImages: ['https://thumbs.example.com/w/vid-1/recreate/00.jpg', 'https://thumbs.example.com/w/vid-1/recreate/01.jpg'],
      })],
      undefined,
      {},
    );
    expect(html).toContain('data-is-slideshow="1"');
    expect(html).toContain('data-slide-count="2"');
    expect(html).toContain('data-select-video="vid-1"');
  });

  test('plain videos stay unselectable for experiments', () => {
    const html = renderGallery([fakeCard()], undefined, {});
    expect(html).toContain('data-is-slideshow="0"');
    expect(html).toContain('data-slide-count="0"');
    expect(html).not.toContain('data-select-video="vid-1"');
  });
});

describe('renderGallery media wiring', () => {
  test('cards carry data-cover-uri and the player carries data-video-uri', () => {
    const html = renderGallery([fakeCard()], undefined, {});
    expect(html).toContain('data-cover-uri="covers://slashloop/vid-1"');
    expect(html).toContain('data-video-uri="videos://slashloop/vid-1"');
    expect(html).toContain('class="player-wrap"');
  });

  test('the player sits over the cover instead of repeating it as a poster', () => {
    const html = renderGallery([fakeCard()], undefined, {});
    expect(html).toMatch(/<div class="media"><img class="thumb"[^>]*\/><div class="player-wrap"><video id="v-vid-1"/);
    expect(html).not.toContain('poster=');
  });

  test('framed pages report their content height so the host sizes the iframe', () => {
    const html = renderGallery([fakeCard()], undefined, {});
    expect(html).toContain("method: 'ui/notifications/size-changed'");
    expect(html).toContain('new ResizeObserver(measure)');
  });

  test('every card carries a Copy ID button next to its index badge (SLA-827)', () => {
    const html = renderGallery([fakeCard({ id: 'vid-"x', index: 4 })], undefined, {});
    expect(html).toMatch(/<div class="index-tag">\s*<span class="index-badge"[^>]*>4<\/span>\s*<button type="button" class="copy-id" data-copy-id="vid-&quot;x"/);
    // The click handler reads the same attribute the card emits.
    expect(html).toContain("closest('[data-copy-id]')");
  });

  test('cover-less cards expose the placeholder as the blob-read target', () => {
    const html = renderGallery([fakeCard({ thumbUrl: null })], undefined, {});
    expect(html).toContain('<div class="thumb placeholder" data-cover-uri="covers://slashloop/vid-1">');
    expect(html).not.toContain('<img class="thumb"');
  });

  test('cards without stored media declare no resource URIs', () => {
    const html = renderGallery(
      [fakeCard({ mediaUrl: null, coverUri: null, videoUri: null, thumbUrl: null })],
      undefined,
      {},
    );
    // The page script legitimately mentions the attribute names; the `="`
    // form only appears on real card attributes.
    expect(html).not.toContain('data-cover-uri="');
    expect(html).not.toContain('data-video-uri="');
  });
});

// ── SLA-431: the edit wizard must emit the exact copy structurally ──────────
//
// The wizard's inline script runs in a sandboxed iframe and cannot call a module
// helper, so buildPayload() cannot be invoked from a unit test. These are
// source-level guards, the same shape as the data-slide-count guard above: they
// fail if the emission sites are deleted or renamed. Without them the F1 defect
// (prose-only copy, so the pin never engages on the product's own path) can
// return unnoticed while every behavioural test still passes.
// The inline script is emitted through a TypeScript template literal, so a
// source-level look at gallery.ts is not what the browser receives. Template
// escapes are resolved before serving: a real newline written inside a
// single-quoted JS string survives into the served script as a SyntaxError and
// stops EVERY handler on the page from registering, leaving the gallery inert
// while the TypeScript still compiles and every source guard still passes.
// So parse the SERVED script, not the source.
describe('served page script parses', () => {
  test('the inline script the browser receives is syntactically valid', () => {
    const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Function(script!)).not.toThrow();
    // Parseability alone is not the intent: deleting the separator outright
    // still parses, and the label silently loses its line break. The served
    // script must carry the ESCAPE, which JS reads as the newline.
    expect(script).toContain("tool:\\n'");
  });
});

test('served character edit payload keeps copy and matches the MCP instructions', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  expect(html).toContain('<option value="character">Character</option>');
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const fields: Record<string, string> = {
    'edit-variable': 'character', 'edit-character': ' Short blond hair ', 'edit-lang': 'English',
    // Stale copy inputs must never ride on a character edit.
    'edit-hook': 'Stale replacement text', 'edit-ov-2': '',
  };
  const build = script.slice(script.indexOf('function buildPayload()'), script.indexOf('// sourceSlides is display-only'));
  const payload = new Function('selCards', 'selected', 'mode', 'str', build + '; return buildPayload();')(
    () => [{ getAttribute: () => '3' }], ['vid-1'], 'edit', (id: string) => (fields[id] ?? '').trim(),
  );
  expect(payload.instructions).toEqual(editInstructions(undefined, [], 'English', { variables: ['character'], character: 'Short blond hair' }));
  expect(payload.instructions).not.toHaveProperty('copyOverrides');
  const { surveyMode, ...rest } = payload;
  expect(Create.safeParse({ workspaceId: 'w1', idempotencyKey: 'gallery:character', ...rest }).success).toBe(true);
  // Run the served host/chat conversion too, so it cannot silently fall back to hook edits.
  const conversion = script.slice(script.indexOf('var chatPayload;'), script.indexOf("document.getElementById('exp-host-payload').textContent"));
  const chat = new Function('mode', 'p', 'str', conversion + '; return chatPayload;')('edit', payload, (id: string) => (fields[id] ?? '').trim());
  expect(chat).toMatchObject({ mode: 'edit', variables: ['character'], character: 'Short blond hair', videoIds: ['vid-1'] });
  expect(chat).not.toHaveProperty('hook');
  expect(chat).not.toHaveProperty('overlayTexts');
  expect(chat).not.toHaveProperty('instructions');
});

test('served gallery supports combined exploration and emits the matching MCP create input', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  expect(html).toContain('id="create-test-mode"');
  expect(html).toContain('<option value="exploration">Explore combinations</option>');
  expect(html).toContain('value="slides"');
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const build = script.slice(script.indexOf('function buildPayload()'), script.indexOf('// sourceSlides is display-only'));
  const conversion = script.slice(script.indexOf('var chatPayload;'), script.indexOf("document.getElementById('exp-host-payload').textContent"));
  const fields: Record<string, string> = { 'create-goal': 'Combined hook and character test', 'create-direction': 'Short blond hair and a question hook', 'create-test-mode': 'exploration' };
  const str = (id: string) => fields[id] ?? '';
  const selectedVars = ['hook', 'character', 'visualStyle'];
  const run = () => new Function('selCards', 'selected', 'mode', 'str', 'checkedVars', 'num', build + '; return buildPayload();')(
    () => [{ getAttribute: () => '3' }], ['vid-1'], 'create', str, () => selectedVars, (_id: string, fallback: number) => fallback,
  );
  const payload = run();
  expect(payload.instructions).toMatchObject({ variables: selectedVars, mode: 'exploration', direction: fields['create-direction'] });
  const chat = new Function('mode', 'p', 'str', conversion + '; return chatPayload;')('create', payload, str);
  expect(chat.instructions).toEqual(payload.instructions);
  expect(chat).not.toHaveProperty('surveyMode');
  expect(Create.safeParse({ workspaceId: 'w1', idempotencyKey: 'gallery:combined', ...chat }).success).toBe(true);
  fields['create-test-mode'] = 'controlled';
  expect(run().instructions.mode).toBe('controlled');
  selectedVars.push('slides');
  expect(run().instructions.mode).toBe('exploration');
});

// SLA-802: the wizard's third source choice. Runs the SERVED script, like the tests above.
describe('brief (no source video) wizard', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const build = script.slice(script.indexOf('function buildPayload()'), script.indexOf('// sourceSlides is display-only'));
  const conversion = script.slice(script.indexOf('var chatPayload;'), script.indexOf("document.getElementById('exp-host-payload').textContent"));
  const fields: Record<string, string> = {
    'create-goal': 'Test a hook with no source', 'create-direction': 'Slide 1 overlay "Stop scrolling". '.repeat(100), 'create-lang': 'German',
    'create-brand': 'Acme', 'create-audience': 'busy parents', 'create-locks': ' No faces \n\nNo logos\n',
  };
  const str = (id: string) => (fields[id] ?? '').trim();
  const num = (id: string, fallback: number) => ({ 'create-slides': 6, 'create-count': 2, 'create-credits': 150 } as Record<string, number>)[id] ?? fallback;
  const run = () => new Function('selCards', 'selected', 'mode', 'str', 'checkedVars', 'num', build + '; return buildPayload();')(
    () => [], [], 'brief', str, () => ['hook'], num,
  );

  test('offers the third source choice and a standalone entry point', () => {
    expect(html).toContain('value="brief"');
    expect(html).toContain('Start from a brief');
    expect(html).toContain('no source video');
    expect(html).toContain('id="exp-brief-start"');
    expect(html).toContain('id="create-locks"');
    expect(() => new Function(script)).not.toThrow();
  });

  test('emits a payload with no videoIds that the brief request schema accepts', () => {
    const payload = run();
    expect(payload.surveyMode).toBe('brief');
    expect(payload).not.toHaveProperty('videoIds');
    expect(payload).toMatchObject({ variantCount: 2, slideCount: 6, maxCredits: 150 });
    expect(payload.instructions).toMatchObject({ goal: fields['create-goal'], brand: 'Acme', audience: 'busy parents', language: 'German', variables: ['hook'], lockedConstraints: ['No faces', 'No logos'] });
    expect(payload.instructions.direction.length).toBeGreaterThan(2000);
    const { surveyMode, ...rest } = payload;
    expect(CreateBriefRequest.safeParse({ workspaceId: 'w1', idempotencyKey: 'gallery:brief', ...rest }).success).toBe(true);
  });

  test('the chat/host conversion names the mode so create_experiment takes the brief path', () => {
    const payload = run();
    const chat = new Function('mode', 'p', 'str', conversion + '; return chatPayload;')('brief', payload, str);
    expect(chat).toMatchObject({ mode: 'brief', slideCount: 6, variantCount: 2 });
    expect(chat).not.toHaveProperty('surveyMode');
    expect(chat).not.toHaveProperty('videoIds');
  });
});

// SLA-894: the wizard's character edit and the MCP tool are two producers of one request; they must agree on the prose and the cap.
describe('character edit wizard payload agrees with the tool', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const build = script.slice(script.indexOf('function buildPayload()'), script.indexOf('// sourceSlides is display-only'));
  const CHARACTER = 'A woman in her fifties with red hair';
  const fields: Record<string, string> = { 'edit-variable': 'character', 'edit-character': CHARACTER, 'edit-lang': 'English' };
  const str = (id: string) => (fields[id] ?? '').trim();
  const payload = () => new Function('selCards', 'selected', 'mode', 'str', 'checkedVars', 'num', build + '; return buildPayload();')(
    () => [{ getAttribute: () => '8' }], ['vid1'], 'edit', str, () => [], () => 0,
  );

  test('same direction string and the same credit ceiling as create_experiment mode edit', () => {
    const p = payload();
    const tool = editInstructions(undefined, [], 'English', { variables: ['character'], character: CHARACTER });
    expect(p.instructions.direction).toBe(tool.direction);
    expect(p.instructions.goal).toBe(tool.goal);
    expect(p.maxCredits).toBe(EDIT_MAX_CREDITS);
    expect(p.slideCount).toBe(8);
  });
});

describe('edit-mode payload emission (source guards)', () => {
  const source = readFileSync(new URL('../ui/gallery.ts', import.meta.url), 'utf8');

  test('the edit payload carries structured copyOverrides next to the prose', () => {
    // Exact values keyed by 0-based slide index, including explicit blanks.
    // Only touched slides get a key (SLA-458); an untouched slide is absent.
    expect(source).toContain("if (hook !== null) copyOverrides['0'] = hook;");
    expect(source).toContain("if (t !== null) copyOverrides[String(k + 1)] = t;");
    expect(source).toContain('copyOverrides: copyOverrides,');
    // Bounded by the clamped slideCount, ONCE, before either carrier is built.
    // A long deck still shows a box per source slide, but a key per box — or a
    // prose line per box — would exceed a cap and be refused at create time.
    expect(source).toContain('overlays = overlays.slice(0, Math.min(overlays.length, Math.max(0, slideCount - 1)));');
    // The slice must come BEFORE the prose lines are built, or direction stays
    // unbounded and a 10-slide deck fails on the 2000-char field instead.
    const slice = source.indexOf('overlays = overlays.slice(0,');
    const lines = source.indexOf('var lines = [hook === null');
    const keys = source.indexOf("copyOverrides[String(k + 1)] = t;");
    expect(slice).toBeGreaterThan(-1);
    expect(lines).toBeGreaterThan(slice);
    expect(keys).toBeGreaterThan(slice);
  });

  test('review-only data never rides on the payload object', () => {
    // Should-fix 4: create mode builds the host/chat box with
    // Object.assign({}, p), so a property attached to p for display is pasted
    // out as a create_experiment parameter that does not exist.
    expect(source).toContain('function reviewHtml(p, sourceSlides)');
    expect(source).toContain('reviewHtml(p, srcSlides)');
    expect(source).not.toContain('p.sourceSlides');
  });

  test('the not-rendered row reads correctly for a single dropped slide', () => {
    // Should-fix 5: a 9-photo deck is the most likely trigger and is the bottom
    // of the clamped range, so "Slides 9-9" is the common case, not an edge one.
    expect(source).toContain("sourceSlides === p.slideCount + 1 ? 'Slide ' : 'Slides '");
  });

  test('the host/chat payload is a real edit call, not a prose-only create', () => {
    // Deleting surveyMode alone left the pasted call with no mode, so it fell
    // through to create mode and the requested copy was never pinned.
    expect(source).toContain("chatPayload = { mode: 'edit', videoIds: p.videoIds };");
    expect(source).toContain('chatPayload.overlayTexts = ovs;');
  });
});

// ── SLA-787: the wizard's "draw overlay text with code" checkbox ────────────
describe('wizard script-overlay checkbox (SLA-787)', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const build = script.slice(script.indexOf('function forceScriptOverlay()'), script.indexOf('// sourceSlides is display-only'));
  const conversion = script.slice(script.indexOf('var chatPayload;'), script.indexOf("document.getElementById('exp-host-payload').textContent"));

  test('renders one checkbox per step-2 form, unchecked by default', () => {
    expect(html).toMatch(/<input type="checkbox" id="edit-script-overlay"\/>/);
    expect(html).toMatch(/<input type="checkbox" id="create-script-overlay"\/>/);
  });

  function emit(mode: 'edit' | 'create', checkedIds: string[]) {
    const fields: Record<string, string> = {
      'edit-hook': 'New hook', 'edit-lang': 'English', 'create-goal': 'Beat the hook', 'edit-variable': 'hook',
    };
    const str = (id: string) => fields[id] ?? '';
    const doc = { getElementById: (id: string) => ({ checked: checkedIds.includes(id), dataset: { slides: '3' } }) };
    const touched = (id: string) => id === 'edit-hook';
    const payload = new Function('selCards', 'selected', 'mode', 'str', 'checkedVars', 'num', 'touched', 'document', build + '; return buildSurveyPayload();')(
      () => [{ getAttribute: () => '3' }], ['vid-1'], mode, str, () => ['hook'], (_id: string, d: number) => d, touched, doc,
    );
    const chat = new Function('mode', 'p', 'str', conversion + '; return chatPayload;')(mode, payload, str);
    return { payload, chat };
  }

  test.each([['edit', 'edit-script-overlay'], ['create', 'create-script-overlay']] as const)('%s: checked forces overlayMode script, unchecked leaves the key out', (mode, id) => {
    const on = emit(mode, [id]);
    expect(on.payload.instructions.overlayMode).toBe('script');
    const { surveyMode, ...rest } = on.payload;
    expect(Create.safeParse({ workspaceId: 'w1', idempotencyKey: 'gallery:overlay', ...rest }).success).toBe(true);
    const off = emit(mode, []);
    expect(off.payload.instructions).not.toHaveProperty('overlayMode');
    expect(off.chat).not.toHaveProperty('overlayMode');
    // The other mode's box must not leak into this mode's payload.
    const other = emit(mode, [mode === 'edit' ? 'create-script-overlay' : 'edit-script-overlay']);
    expect(other.payload.instructions).not.toHaveProperty('overlayMode');
  });

  test('the host/chat call carries it where create_experiment reads it', () => {
    expect(emit('edit', ['edit-script-overlay']).chat).toMatchObject({ mode: 'edit', overlayMode: 'script' });
    expect(emit('create', ['create-script-overlay']).chat.instructions).toMatchObject({ overlayMode: 'script' });
  });
});

// ── SLA-458: "never touched" and "deliberately cleared" must not share a wire value ──
//
// Run the SERVED script's buildPayload()/conversion against stubbed inputs and
// assert on what the wizard emits, not on the template.
describe('edit wizard: omitted vs explicit blank (SLA-458)', () => {
  const html = renderGallery([fakeCard({ isSlideshow: true, experimentEligible: true })], undefined, {});
  const script = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const build = script.slice(script.indexOf('function buildPayload()'), script.indexOf('// sourceSlides is display-only'));
  const conversion = script.slice(script.indexOf('var chatPayload;'), script.indexOf("document.getElementById('exp-host-payload').textContent"));

  function emit(slides: number, sourceSlideCount: number, values: Record<string, string>, touchedIds: string[]) {
    const str = (id: string) => (values[id] ?? '').trim();
    const touched = (id: string) => touchedIds.includes(id);
    const doc = { getElementById: () => ({ dataset: { slides: String(slides) } }) };
    const payload = new Function('selCards', 'selected', 'mode', 'str', 'touched', 'document', build + '; return buildPayload();')(
      () => [{ getAttribute: () => String(sourceSlideCount) }], ['vid-1'], 'edit', str, touched, doc,
    );
    const chat = new Function('mode', 'p', 'str', conversion + '; return chatPayload;')('edit', payload, str);
    return { payload, chat };
  }

  test('only the hook touched: no overlay key is emitted for the untouched slides', () => {
    const { payload, chat } = emit(4, 4, { 'edit-hook': 'New hook' }, ['edit-hook']);
    expect(payload.instructions.copyOverrides).toEqual({ '0': 'New hook' });
    expect(payload.instructions.direction).not.toContain('strip');
    expect(payload.instructions.direction).toContain('Slide 2: unchanged');
    expect(chat.hook).toBe('New hook');
    expect(chat.overlayTexts).toEqual([]);
    const { surveyMode, ...rest } = payload;
    expect(Create.safeParse({ workspaceId: 'w1', idempotencyKey: 'gallery:omit', ...rest }).success).toBe(true);
  });

  test('a touched-then-cleared slide is still an explicit blank that strips', () => {
    const { payload, chat } = emit(4, 4, { 'edit-hook': 'New hook', 'edit-ov-3': '' }, ['edit-hook', 'edit-ov-3']);
    expect(payload.instructions.copyOverrides).toEqual({ '0': 'New hook', '2': '' });
    expect(payload.instructions.direction).toContain('Slide 3: "" (strip — no text)');
    expect(payload.instructions.direction).toContain('Slide 2: unchanged');
    // Positional host carrier: slide 2 is a null gap, slide 3 the blank.
    expect(chat.overlayTexts).toEqual([null, '']);
  });

  test('an untouched hook is omitted too, and a gap between edited slides is null in the pasted call', () => {
    const { payload, chat } = emit(4, 4, { 'edit-ov-2': 'Two', 'edit-ov-4': 'Four' }, ['edit-ov-2', 'edit-ov-4']);
    expect(payload.instructions.copyOverrides).toEqual({ '1': 'Two', '3': 'Four' });
    expect(chat).not.toHaveProperty('hook');
    expect(chat.overlayTexts).toEqual(['Two', null, 'Four']);
    // The pasted tool call and the site payload describe the same edit.
    expect(payload.instructions).toEqual(editInstructions(undefined, ['Two', null, 'Four'], 'English'));
  });

  test('long deck: the clamp still bounds the keys, and only touched slides carry any', () => {
    const { payload } = emit(12, 12, { 'edit-hook': 'H', 'edit-ov-2': 'Two', 'edit-ov-12': 'Twelve' }, ['edit-hook', 'edit-ov-2', 'edit-ov-12']);
    expect(payload.slideCount).toBe(8);
    expect(payload.instructions.copyOverrides).toEqual({ '0': 'H', '1': 'Two' });
  });

  test('opening the modal resets the hook box and its touched flag', () => {
    const open = script.slice(script.indexOf('function buildEditOverlays()'), script.indexOf('function checkedVars()'));
    const hook = { value: 'stale hook', dataset: { touched: '1' } as Record<string, string> };
    const wrap = { innerHTML: 'x', dataset: {} as Record<string, string>, appendChild: () => {} };
    const doc = {
      getElementById: (id: string) => (id === 'edit-hook' ? hook : wrap),
      createElement: () => ({ addEventListener: () => {}, appendChild: () => {} }),
    };
    new Function('selCards', 'markTouched', 'document', open + '; buildEditOverlays();')(
      () => [{ getAttribute: () => '3' }], () => {}, doc,
    );
    expect(hook.value).toBe('');
    expect(hook.dataset.touched).toBeUndefined();
    expect(wrap.dataset.slides).toBe('3');
  });
});

// ── SLA-2001: covers and videos preload through one bounded queue ──────────
//
// The old loader fired a resources/read per cover as soon as its card
// intersected; in an auto-resized host iframe that is every card on the page at
// once, the tail timed out, and nothing retried. These tests run the queue the
// browser actually receives (sliced out of the served script).
describe('gallery asset preloader', () => {
  const served = () => {
    const html = renderGallery(
      Array.from({ length: 24 }, (_, i) => fakeCard({ id: `vid-${i}`, index: i + 1 })), undefined, {},
    );
    return html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  };
  type Job = { key: string; video: boolean; run: () => unknown };
  type Queue = {
    add(lane: 'hi' | 'lo', job: Job): boolean; front(job: Job): void;
    reset(): void; remove(key: string): void; size(): number;
  };
  const makeQueue = (limit: number): Queue => {
    const script = served();
    const src = script.slice(script.indexOf('// ASSET_QUEUE_START'), script.indexOf('// ASSET_QUEUE_END'));
    expect(src).toContain('function createAssetQueue');
    return new Function(src + '; return createAssetQueue;')()(limit);
  };
  const deferred = () => {
    let resolve!: () => void, reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const tick = () => new Promise(r => setTimeout(r, 0));

  test('never runs more than the limit at once, however many covers a page has', async () => {
    const q = makeQueue(4);
    const pending: Array<ReturnType<typeof deferred>> = [];
    let live = 0, peak = 0, finished = 0;
    for (let i = 0; i < 24; i++) {
      q.add('hi', { key: `c:${i}`, video: false, run: () => {
        live++; peak = Math.max(peak, live);
        const d = deferred(); pending.push(d);
        return d.promise.then(() => { live--; finished++; });
      } });
    }
    expect(pending.length).toBe(4);
    while (finished < 24) { pending.shift()!.resolve(); await tick(); }
    expect(peak).toBe(4);
    expect(q.size()).toBe(0);
  });

  test('a failed job frees its slot instead of stalling the queue', async () => {
    const q = makeQueue(1);
    const ran: string[] = [];
    q.add('hi', { key: 'a', video: false, run: () => { ran.push('a'); return Promise.reject(new Error('timed out')); } });
    q.add('hi', { key: 'b', video: false, run: () => { ran.push('b'); throw new Error('sync throw'); } });
    q.add('hi', { key: 'c', video: false, run: () => { ran.push('c'); return null; } });
    await tick(); await tick(); await tick();
    expect(ran).toEqual(['a', 'b', 'c']);
  });

  test('current-page covers beat prefetch work; only one video loads at a time', async () => {
    const q = makeQueue(2);
    const started: string[] = [];
    const gates: Record<string, ReturnType<typeof deferred>> = {};
    const job = (key: string, video = false): Job => ({ key, video, run: () => {
      started.push(key); gates[key] = deferred(); return gates[key]!.promise;
    } });
    q.add('lo', job('v:1', true));
    // v:1 took a slot immediately (queue was empty); now block the other slot.
    q.add('hi', job('c:1'));
    q.add('lo', job('v:2', true));
    q.add('lo', job('c:next'));
    q.add('hi', job('c:2'));
    expect(started).toEqual(['v:1', 'c:1']);
    gates['c:1']!.resolve(); await tick();
    expect(started).toEqual(['v:1', 'c:1', 'c:2']); // hi before lo
    gates['c:2']!.resolve(); await tick();
    // v:2 is next in lo but a video is already running — c:next jumps it.
    expect(started).toEqual(['v:1', 'c:1', 'c:2', 'c:next']);
    gates['v:1']!.resolve(); await tick();
    expect(started.at(-1)).toBe('v:2');
  });

  test('dedupes by key, and reset/remove/front re-plan queued work only', async () => {
    const q = makeQueue(1);
    const started: string[] = [];
    const gate = deferred();
    const job = (key: string): Job => ({ key, video: false, run: () => { started.push(key); return key === 'busy' ? gate.promise : null; } });
    q.add('hi', job('busy'));
    expect(q.add('hi', job('busy'))).toBe(false); // running counts as present
    q.add('lo', job('old-page'));
    q.add('lo', job('dropped'));
    q.reset();                       // page changed: queued work is re-planned
    q.add('lo', job('x'));
    q.add('lo', job('y'));
    q.add('lo', job('gone'));
    q.remove('gone');
    q.front(job('y'));               // intent: y jumps ahead of x
    gate.resolve(); await tick(); await tick(); await tick();
    expect(started).toEqual(['busy', 'y', 'x']);
  });

  test('wiring: covers retry, carry a cover deadline, and prefetch stays bounded', () => {
    const script = served();
    // The no-retry IntersectionObserver loader is gone.
    expect(script).not.toContain('io.unobserve');
    expect(script).toContain('MCP.readResource(uri, COVER_TIMEOUT_MS)');
    expect(script).toContain('MCP.readResource(uri, VIDEO_TIMEOUT_MS)');
    expect(script).toContain('tries >= COVER_RETRIES');
    expect(script).toMatch(/VIDEO_PREFETCH_BUDGET = \d+/);
    expect(script).toContain('navigator.connection.saveData');
    // Every page change re-plans around the shown page and its neighbours.
    expect(script).toContain('preloadPage(true)');
    expect(script).toContain('next: matched.slice(end, end + ps)');
    // A background prefetch must not strip the ▶ overlay off a hidden player.
    const load = script.slice(script.indexOf('function loadViaHost'), script.indexOf('function attachPlayOverlay'));
    expect(load).not.toContain('removeOverlay(v)');
  });
});
