-- Account profile re-sync (SLA-1816): when the handle/name/avatar were last re-read from the
-- platform, so a renamed Instagram/YouTube account relabels itself. NULL = never re-read.
ALTER TABLE social_integrations ADD COLUMN profile_synced_at INTEGER;
