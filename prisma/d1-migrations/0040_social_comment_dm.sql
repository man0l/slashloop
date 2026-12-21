-- Comment-to-DM (Instagram Private Replies): when someone comments on a post
-- of a connected Instagram account, send them one DM (src/social/comment-dm.ts).
--
-- social_comment_dm_rules — at most one rule per connected account.
--   keywords   — JSON string[]; a comment matches when it contains any of them
--                (case-insensitive, whole word). '[]' = every comment matches.
--   message    — the DM text sent as the Private Reply.
--   enabled_at — comments older than this are never answered, so turning a
--                rule on does not DM everyone who commented last week.
--   next_at    — when the account's recent comments are read next.
--   last_error — the last failed read, shown by get_comment_dm; NULL = healthy.
--
-- social_comment_dms — one row per comment the rule handled. The primary key
--   is the dedupe: a comment is claimed (INSERT) before its DM is sent, so a
--   retry or an overlapping tick never DMs the same comment twice (Meta allows
--   only one Private Reply per comment anyway).
--   status — 'sending' (claimed) | 'sent' | 'failed' | 'skipped' (no keyword match).

CREATE TABLE IF NOT EXISTS social_comment_dm_rules (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  keywords TEXT NOT NULL DEFAULT '[]',
  message TEXT NOT NULL,
  enabled_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS social_comment_dm_rules_integration_idx ON social_comment_dm_rules (integration_id);
CREATE INDEX IF NOT EXISTS social_comment_dm_rules_due_idx ON social_comment_dm_rules (enabled, next_at);

CREATE TABLE IF NOT EXISTS social_comment_dms (
  integration_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  media_id TEXT NOT NULL,
  commenter TEXT,
  comment_text TEXT,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (integration_id, comment_id)
);
CREATE INDEX IF NOT EXISTS social_comment_dms_recent_idx ON social_comment_dms (integration_id, created_at);
