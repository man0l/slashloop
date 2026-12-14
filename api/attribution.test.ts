// Sign-up attribution (SLA-1916): first write wins, only fresh sign-ups are tagged.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';

type UserRow = Record<string, unknown> & { id: string; email: string; attrAt: Date | null };
let users: UserRow[] = [];
let workspaces: Array<{ ownerId: string; createdAt: Date }> = [];
let authUser: string | null = 'u-new';

let attributionApi: typeof import('./attribution.js');
let restore: Array<() => void> = [];

beforeAll(async () => {
  const realDb = { ...(await import('../src/db.js')) };
  const realAuthz = { ...(await import('../src/lib/authz.js')) };
  restore = [() => mock.module('../src/db.js', () => realDb), () => mock.module('../src/lib/authz.js', () => realAuthz)];
  mock.module('../src/db.js', () => ({
    ...realDb,
    db: {
      user: {
        findUnique: async ({ where }: { where: { id: string } }) => users.find((u) => u.id === where.id) ?? null,
        upsert: async ({ where, create }: { where: { id: string }; create: { id: string; email: string } }) => {
          if (!users.some((u) => u.id === where.id)) users.push({ ...create, attrAt: null });
        },
        updateMany: async ({ where, data }: { where: { id: string; attrAt: null }; data: Record<string, unknown> }) => {
          const hit = users.filter((u) => u.id === where.id && u.attrAt === null);
          for (const u of hit) Object.assign(u, data);
          return { count: hit.length };
        },
      },
      workspace: {
        findFirst: async ({ where }: { where: { ownerId: string } }) =>
          workspaces.filter((w) => w.ownerId === where.ownerId).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null,
      },
    },
  }));
  mock.module('../src/lib/authz.js', () => ({
    ...realAuthz,
    requireAuth: async (request: Request) =>
      authUser
        ? { ok: true, userId: authUser, email: 'new@x.co' }
        : { ok: false, response: realAuthz.jsonResponse(401, { error: 'invalid_token' }, request) },
  }));
  attributionApi = await import('./attribution.js');
});
afterAll(() => {
  for (const r of restore) r();
});

const post = (body: unknown) =>
  attributionApi.POST(new Request('https://mcp.slashloop.dev/api/attribution', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const get = () => attributionApi.GET(new Request('https://mcp.slashloop.dev/api/attribution'));

const BODY = {
  source: 'google', medium: 'organic', landingPath: '/tools/tiktok-scraper/', referrer: 'www.google.com',
  ctaPath: 'tiktok-scraper', ctaContent: 'track-creator', touchedAt: new Date().toISOString(),
};

beforeEach(() => {
  users = [];
  workspaces = [];
  authUser = 'u-new';
});

describe('/api/attribution', () => {
  test('requires auth', async () => {
    authUser = null;
    expect((await post(BODY)).status).toBe(401);
    expect((await get()).status).toBe(401);
  });

  test('stores the first touch on a brand-new user and reads it back', async () => {
    const res = await post(BODY);
    expect(await res.json()).toEqual({ recorded: true });
    expect(users[0]).toMatchObject({ id: 'u-new', email: 'new@x.co', attrSource: 'google', attrLandingPath: '/tools/tiktok-scraper/', attrCtaPath: 'tiktok-scraper' });
    const back = (await (await get()).json()) as { attribution: Record<string, unknown> };
    expect(back.attribution).toMatchObject({ attrSource: 'google', attrCtaContent: 'track-creator' });
  });

  test('never overwrites a stored attribution', async () => {
    await post(BODY);
    const again = await post({ ...BODY, source: 'newsletter', landingPath: '/pricing' });
    expect(await again.json()).toEqual({ recorded: false, reason: 'already_attributed' });
    expect(users[0].attrSource).toBe('google');
  });

  test('tags a user whose workspace was just created, not an established account', async () => {
    workspaces = [{ ownerId: 'u-new', createdAt: new Date(Date.now() - 3600_000) }];
    expect(await (await post(BODY)).json()).toEqual({ recorded: true });

    users = [];
    workspaces = [{ ownerId: 'u-new', createdAt: new Date(Date.now() - 3 * 24 * 3600_000) }];
    expect(await (await post(BODY)).json()).toEqual({ recorded: false, reason: 'existing_account' });
    expect(users).toHaveLength(0);
  });

  test('rejects malformed bodies', async () => {
    expect((await post('{nope')).status).toBe(400);
    expect((await post({ source: 'x', landingPath: 'no-slash' })).status).toBe(400);
  });
});
