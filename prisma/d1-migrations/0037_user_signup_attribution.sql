-- Sign-up attribution (SLA-1916): first touch (utm_*, landing path, external
-- referrer host) and the tool page whose sign-up CTA was clicked, stored on the
-- user by POST /api/attribution (api/attribution.ts). attrAt NULL = not attributed.
-- Report by tool/page: docs/signup-attribution.md.
--
-- Apply with: wrangler d1 migrations apply slashloop --remote
ALTER TABLE "User" ADD COLUMN "attrSource" TEXT;
ALTER TABLE "User" ADD COLUMN "attrMedium" TEXT;
ALTER TABLE "User" ADD COLUMN "attrCampaign" TEXT;
ALTER TABLE "User" ADD COLUMN "attrContent" TEXT;
ALTER TABLE "User" ADD COLUMN "attrTerm" TEXT;
ALTER TABLE "User" ADD COLUMN "attrLandingPath" TEXT;
ALTER TABLE "User" ADD COLUMN "attrReferrer" TEXT;
ALTER TABLE "User" ADD COLUMN "attrCtaPath" TEXT;
ALTER TABLE "User" ADD COLUMN "attrCtaContent" TEXT;
ALTER TABLE "User" ADD COLUMN "attrTouchedAt" DATETIME;
ALTER TABLE "User" ADD COLUMN "attrAt" DATETIME;

-- Per-page / per-tool report joins User -> Workspace on ownerId.
CREATE INDEX IF NOT EXISTS "User_attrAt_idx" ON "User" ("attrAt");
