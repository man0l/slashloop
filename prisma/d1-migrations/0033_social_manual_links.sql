-- SLA-1789: a link pasted for a manually posted group used to be written to
-- every platform's row (the Instagram link showed on the Threads post). Links
-- now route to the post of their own platform (src/social/links.ts); clear
-- the ones already stored on another platform's row, so the manual lookup
-- (src/social/manual-lookup.ts) matches those rows by caption instead.
UPDATE social_posts SET release_url = NULL
WHERE state = 'MANUAL' AND release_url IS NOT NULL AND NOT (
  (provider = 'instagram' AND (lower(release_url) LIKE '%instagram.com/%' OR lower(release_url) LIKE '%instagr.am/%'))
  OR (provider = 'threads' AND (lower(release_url) LIKE '%threads.net/%' OR lower(release_url) LIKE '%threads.com/%'))
  OR (provider = 'tiktok' AND lower(release_url) LIKE '%tiktok.com/%')
  OR (provider = 'youtube' AND (lower(release_url) LIKE '%youtube.com/%' OR lower(release_url) LIKE '%youtu.be/%'))
  OR (provider = 'pinterest' AND (lower(release_url) LIKE '%pinterest.%' OR lower(release_url) LIKE '%pin.it/%'))
);

-- The lookup's due scan: MANUAL rows that have no platform id yet.
CREATE INDEX IF NOT EXISTS social_posts_manual_lookup_idx ON social_posts (publish_date) WHERE state = 'MANUAL' AND release_id IS NULL;
