-- Deleted posts and "is this your post?" suggestions (SLA-1955).
--   deleted_at — when the metrics sync confirmed the post is gone from the
--                platform (the user deleted a flop). The row stays, shown as
--                "Deleted" with its last counters; the user can still remove
--                it with Delete. NULL = live.
--   suggestion — MANUAL rows only: JSON { candidate, rejected } written by the
--                discovery run when no post matched for sure. candidate is the
--                account's post that most likely is this one ({ releaseId,
--                url, publishedAt, text }), the user confirms or rejects it;
--                rejected lists the platform ids the user said no to.
ALTER TABLE social_posts ADD COLUMN deleted_at INTEGER;
ALTER TABLE social_posts ADD COLUMN suggestion TEXT;

-- Posts the metrics sync already froze as deleted (SLA-1810) read as deleted now.
UPDATE social_posts SET deleted_at = COALESCE(metrics_synced_at, updated_at)
WHERE deleted_at IS NULL AND metrics_error LIKE 'Deleted on the platform%';
