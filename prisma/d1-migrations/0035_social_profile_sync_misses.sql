-- Profile sync back-off (SLA-1855): consecutive reads that returned no usable profile, so the
-- sync backs off to daily, then weekly, instead of warning every interval. 0 = last read was fine.
ALTER TABLE social_integrations ADD COLUMN profile_sync_misses INTEGER NOT NULL DEFAULT 0;
