-- Trial Reels (SLA-1949): an Instagram account may publish a Reel as a trial
-- (shown to non-followers first) once it has 200 followers as a professional
-- account (Business/Creator) or 1,000 as a personal one. The account's
-- follower count and type are read from /me on connect, on every token
-- refresh and on the 6-hourly profile sync (profile-sync.ts), so eligibility
-- is discovered without the user entering anything (src/social/trial-reels.ts).
--   followers    — follower count the platform last reported; NULL = not read yet.
--   account_type — Instagram account_type (BUSINESS | MEDIA_CREATOR | ...); NULL = not read yet.
ALTER TABLE social_integrations ADD COLUMN followers INTEGER;
ALTER TABLE social_integrations ADD COLUMN account_type TEXT;

-- Re-read every Instagram account on the next profile-sync ticks instead of
-- waiting up to 6h, so eligibility is known right after the deploy.
UPDATE social_integrations SET profile_synced_at = NULL WHERE provider = 'instagram';
