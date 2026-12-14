# Sign-up attribution (SLA-1916)

Every sign-up is tagged with where it came from, so sign-ups and paid
conversions can be reported by tool / page.

## How it is captured

1. **slashloop-site** (`src/lib/attribution.js`, loaded on every SPA page and,
   through `/tools/assets/attribution.js`, on every `/tools/*` page) writes
   `localStorage["slashloop:attribution"]` on first arrival:
   `utm_source / medium / campaign / content / term`, the landing path and the
   external referrer **host** (never the full URL). The first touch is never
   overwritten. With no utm, `source` is the referrer host, else `direct`.
2. Sign-up CTAs carry `utm_source=tools&utm_medium=<tool path>&utm_content=cta-strip`
   (the strip on every tool page) or `utm_content=track-creator` (the scraper's
   "Track this creator every night" button). Arriving through one records
   `ctaPath` = the tool page it was clicked on, so a visitor who first landed
   on one tool and signed up from another is credited to both.
3. After the first sign-in the site calls `POST /api/attribution` once.
   `api/attribution.ts` stores it on the `User` row (`attr*` columns, migration
   `0037`). First write wins; a user whose oldest workspace is over 24 h old is
   skipped (`existing_account`), so a returning customer is not re-tagged.

`GET /api/attribution` (same bearer) returns what is stored for the caller.

## Reports

Run against D1 `slashloop` (read-only). "Tool" is the CTA's tool page when
there was one, otherwise the landing page.

Sign-ups by tool / page, last 30 days:

```sql
SELECT COALESCE(NULLIF(attrCtaPath, ''), attrLandingPath) AS page,
       attrSource AS source,
       COUNT(*) AS signups
FROM "User"
WHERE attrAt >= datetime('now', '-30 days')
GROUP BY 1, 2
ORDER BY signups DESC;
```

Paid conversions by tool / page (a user with at least one non-free workspace):

```sql
SELECT COALESCE(NULLIF(u.attrCtaPath, ''), u.attrLandingPath) AS page,
       COUNT(DISTINCT u.id) AS signups,
       COUNT(DISTINCT CASE WHEN w.planKey != 'free' THEN u.id END) AS paid
FROM "User" u
LEFT JOIN "Workspace" w ON w.ownerId = u.id
WHERE u.attrAt IS NOT NULL
GROUP BY 1
ORDER BY signups DESC;
```

Users without `attrAt` pre-date this feature (or blocked storage) and are
simply not attributed.
