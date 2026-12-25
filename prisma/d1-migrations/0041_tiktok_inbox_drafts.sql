-- TikTok drafts: an upload that reached the creator's TikTok inbox used to be
-- stored as PUBLISHED with the publish id as release_id and the inbox link as
-- release_url, and was never looked at again. It now waits as a MANUAL row
-- (store.markSentToInbox) that the manual lookup (src/social/manual-lookup.ts)
-- promotes with the real video id and link once the creator posts the draft.
-- Move the rows already stored to that shape; the publish id goes to
-- pending_data, where the lookup reads it.
UPDATE social_posts
SET state = 'MANUAL', pending_data = json_object('publishId', release_id), release_id = NULL,
    published_at = NULL, metrics_next_at = NULL, metrics_error = NULL
WHERE provider = 'tiktok' AND state = 'PUBLISHED' AND release_url = 'https://www.tiktok.com/messages' AND release_id IS NOT NULL;
