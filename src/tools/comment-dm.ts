// ---------------------------------------------------------------------------
// MCP Tools: Instagram comment-to-DM — connect_instagram_comment_dm,
// set_comment_dm, get_comment_dm.
//
// A rule answers new comments on a connected Instagram account's posts with
// one DM (Meta Private Replies); the social cron tick does the sending
// (src/social/comment-dm.ts). The account needs the comment + messaging
// scopes, which only the link from connect_instagram_comment_dm asks for.
// Ownership follows tag_social_account: the user who connected the account,
// or the owner of a workspace it is shared through.
// ---------------------------------------------------------------------------

import { z } from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { currentUserEmail, currentUserId } from '../context.js';
import { managedOwnerIds, visibleOwnerIds } from '../social/visibility.js';
import { visibleIntegrations } from '../social/posting.js';
import {
  MAX_KEYWORDS,
  MAX_MESSAGE_LENGTH,
  getRule,
  normalizeKeywords,
  parseKeywords,
  recentLog,
  upsertRule,
  type CommentDmLogRow,
  type CommentDmRuleRow,
} from '../social/comment-dm.js';
import { COMMENT_DM_SCOPES } from '../social/providers/instagram.js';
import type { SocialIntegrationRow } from '../social/types.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const text = (payload: unknown, isError = false): ToolResult => ({
  content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

export interface CommentDmToolDeps {
  caller: () => { userId: string; email: string | null } | null;
  resolveOwners: (userId: string, email: string | null) => Promise<string[]>;
  listIntegrations: (owners: string[], healthyOnly: boolean) => Promise<SocialIntegrationRow[]>;
  managedOwners: (userId: string) => Promise<string[]>;
  getRule: (integrationId: string) => Promise<CommentDmRuleRow | undefined>;
  upsertRule: typeof upsertRule;
  recentLog: (integrationId: string, limit: number) => Promise<CommentDmLogRow[]>;
  /** Instagram authorize URL that also asks for COMMENT_DM_SCOPES, signed for this user. */
  connectUrl: (userId: string) => Promise<string>;
}

export const defaultCommentDmToolDeps: CommentDmToolDeps = {
  caller: () => {
    const userId = currentUserId();
    return userId ? { userId, email: currentUserEmail() } : null;
  },
  resolveOwners: visibleOwnerIds,
  listIntegrations: visibleIntegrations,
  managedOwners: managedOwnerIds,
  getRule,
  upsertRule,
  recentLog,
  // Lazy: api/social.ts owns the env → SocialConfig mapping and the OAuth state secret.
  connectUrl: async (userId) => {
    const { socialConfigFromEnv, stateSecret } = await import('../../api/social.js');
    const { InstagramProvider } = await import('../social/providers/instagram.js');
    const { signOAuthState } = await import('../social/oauth-state.js');
    const origin = (process.env.PUBLIC_URL ?? 'https://mcp.slashloop.dev').replace(/\/$/, '');
    const state = await signOAuthState(stateSecret(), userId);
    return new InstagramProvider().generateAuthUrl(socialConfigFromEnv(), `${origin}/api/social/callback/instagram`, state, { extraScopes: COMMENT_DM_SCOPES });
  },
};

function handleOf(row: SocialIntegrationRow): string {
  return row.profile ? `@${row.profile}` : row.name ?? row.internal_id;
}

function presentRule(rule: CommentDmRuleRow | undefined) {
  if (!rule) return null;
  return {
    enabled: rule.enabled === 1,
    message: rule.message,
    keywords: parseKeywords(rule.keywords),
    matches: parseKeywords(rule.keywords).length ? 'comments containing a keyword' : 'every comment',
    answersCommentsSince: new Date(rule.enabled_at * 1000).toISOString(),
    lastCheckedAt: rule.last_run_at ? new Date(rule.last_run_at * 1000).toISOString() : null,
    lastError: rule.last_error,
  };
}

export function registerCommentDmTools(server: McpServer, d: CommentDmToolDeps = defaultCommentDmToolDeps) {
  async function withCaller(fn: (c: { userId: string; email: string | null }) => Promise<ToolResult>): Promise<ToolResult> {
    const caller = d.caller();
    if (!caller) return text({ error: 'auth_required', message: 'Comment-to-DM needs a signed-in Slashloop account; it is not available over local stdio.' }, true);
    try {
      return await fn(caller);
    } catch (err) {
      console.error(`[comment-dm-tools] ${(err as Error).message}`);
      return text({ error: 'comment_dm_unavailable', message: (err as Error).message }, true);
    }
  }

  /** The caller's Instagram account by id, or an error result. */
  async function ownedInstagram(userId: string, email: string | null, integrationId: string): Promise<SocialIntegrationRow | ToolResult> {
    const owners = await d.resolveOwners(userId, email);
    const row = (await d.listIntegrations(owners, false)).find((r) => r.id === integrationId);
    if (!row) return text({ error: 'not_found', message: 'No visible account has that id. Call list_social_accounts.', integrationId }, true);
    if (row.provider !== 'instagram') return text({ error: 'not_instagram', message: 'Comment-to-DM works on Instagram accounts only.', integrationId }, true);
    if (row.owner_id !== userId && !(await d.managedOwners(userId)).includes(row.owner_id)) {
      return text({ error: 'not_owner', message: 'Only the user who connected this account, or the owner of a workspace it is shared through, can change its comment-to-DM rule.', integrationId }, true);
    }
    return row;
  }

  // ---- connect_instagram_comment_dm ----
  server.tool(
    'connect_instagram_comment_dm',
    'Get the link that connects (or reconnects) an Instagram Business/Creator account WITH comment and messaging access, which comment-to-DM needs '
      + `(adds ${COMMENT_DM_SCOPES.join(' and ')} to the usual Instagram permissions). The user opens the link, logs in on instagram.com and approves; `
      + 'an account that is already connected keeps its id and its posts. The link expires in 5 minutes. Free.',
    {},
    { readOnlyHint: true },
    () => withCaller(async ({ userId }) => {
      const url = await d.connectUrl(userId);
      return text({ url, expiresInSeconds: 300, next: 'After approving, call set_comment_dm with the account id from list_social_accounts.' });
    }),
  );

  // ---- set_comment_dm ----
  server.tool(
    'set_comment_dm',
    'Turn on, change or turn off comment-to-DM for a connected Instagram account: when someone comments on one of the account\'s posts, they get `message` as a DM '
      + '(Instagram Private Reply). With `keywords`, only comments containing one of them (whole word, any case) get the DM; with none, every comment does. '
      + 'Only comments written after the rule is turned on are answered, each at most once, within Meta\'s 7-day window; new comments are checked about every 2 minutes. '
      + 'The account must be connected through connect_instagram_comment_dm (else the rule shows lastError missing_permission). '
      + 'Errors: not_found, not_instagram, not_owner, invalid_message, too_many_keywords. Free.',
    {
      integrationId: z.string().min(1).describe('Instagram account id from list_social_accounts.'),
      message: z.string().describe(`The DM text, up to ${MAX_MESSAGE_LENGTH} characters, e.g. "Here is the app: https://…"`),
      keywords: z.array(z.string()).optional().describe('Trigger words, e.g. ["app","link"]. Omit or [] to answer every comment.'),
      enabled: z.boolean().optional().describe('false turns the rule off (it is kept). Default true.'),
    },
    { readOnlyHint: false },
    ({ integrationId, message, keywords, enabled }) => withCaller(async ({ userId, email }) => {
      const row = await ownedInstagram(userId, email, integrationId);
      if ('content' in row) return row;
      const trimmed = message.trim();
      if (!trimmed || trimmed.length > MAX_MESSAGE_LENGTH) {
        return text({ error: 'invalid_message', message: `The DM text must be 1 to ${MAX_MESSAGE_LENGTH} characters.` }, true);
      }
      const words = normalizeKeywords(keywords ?? []);
      if (words.length > MAX_KEYWORDS) return text({ error: 'too_many_keywords', message: `At most ${MAX_KEYWORDS} keywords.` }, true);
      const rule = await d.upsertRule({ ownerId: row.owner_id, integrationId: row.id, enabled: enabled ?? true, keywords: words, message: trimmed });
      return text({ integrationId: row.id, handle: handleOf(row), rule: presentRule(rule) });
    }),
  );

  // ---- get_comment_dm ----
  server.tool(
    'get_comment_dm',
    'Show the comment-to-DM rule of a connected Instagram account (message, keywords, on/off, last check, lastError) and the latest DMs it sent or failed to send '
      + '(commenter, comment, status sending | sent | failed, error). rule is null when none was set. Errors: not_found, not_instagram, not_owner. Free.',
    {
      integrationId: z.string().min(1).describe('Instagram account id from list_social_accounts.'),
      limit: z.number().int().min(1).max(50).optional().describe('How many recent DMs to list. Default 20.'),
    },
    { readOnlyHint: true },
    ({ integrationId, limit }) => withCaller(async ({ userId, email }) => {
      const row = await ownedInstagram(userId, email, integrationId);
      if ('content' in row) return row;
      const [rule, log] = await Promise.all([d.getRule(row.id), d.recentLog(row.id, limit ?? 20)]);
      return text({
        integrationId: row.id,
        handle: handleOf(row),
        rule: presentRule(rule),
        recent: log.map((r) => ({
          commenter: r.commenter ? `@${r.commenter}` : null,
          comment: r.comment_text,
          status: r.status,
          error: r.error,
          at: new Date(r.updated_at * 1000).toISOString(),
        })),
      });
    }),
  );
}
