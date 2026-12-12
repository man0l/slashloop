-- Own-post discovery (SLA-1899): a post the user makes on a connected account
-- outside Slashloop (straight in the Instagram app) is imported as a tracked
-- PUBLISHED row, so its views reach the stats (src/social/discovery.ts).
--   discovery_cursor  — publish time (unix s) up to which the account's posts
--                       were already considered; NULL = never ran (backfills
--                       the last 30 days). A deleted import is not re-imported.
--   discovery_next_at — when the account is next listed; NULL = due now.
ALTER TABLE social_integrations ADD COLUMN discovery_cursor INTEGER;
ALTER TABLE social_integrations ADD COLUMN discovery_next_at INTEGER;

-- "Which of these listed posts does the account already hold?" (store.takenReleaseIds)
-- reads only the listed ids instead of every row the account ever had.
CREATE INDEX IF NOT EXISTS social_posts_integration_release_idx ON social_posts (integration_id, release_id);
