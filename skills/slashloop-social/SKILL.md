---
name: slashloop-social
description: Schedule posts to connected social accounts (TikTok, YouTube, Instagram, Threads, Pinterest, Facebook Pages) and plan a week of posts across tagged account lanes with a rotation. Use before create_social_post when more than one account or more than one video a day is involved.
---

# Slashloop social posting and lane rotation

Social tools act on the signed-in user's connected accounts and are not
workspace-scoped. OAuth connecting happens in the web app, never over MCP.

## Single posts

1. `list_social_accounts` — account ids, `status` (`active`, `reconnect_needed`,
   `disabled`), plus `tags`, `lane`, `primary`.
2. Media must be on a durable public URL:
   - a public URL elsewhere → `upload_social_media({ url })` copies it in;
   - a **file on local disk** → `create_social_upload({ contentType, sizeBytes })`
     (`video/mp4`, `video/quicktime` ≤ 95MB; `image/jpeg|png|webp` ≤ 20MB; size
     from `(Get-Item <path>).Length` or `stat -c %s <path>`). It returns a
     one-time `uploadUrl` (≈15 min, one upload of exactly that type and size)
     and ready `commands`; fill in `<path>` and run one, e.g.
     `curl.exe -sS -X POST -H "content-type: video/mp4" --data-binary "@C:\path\S0101.mp4" "<uploadUrl>"`.
     The response `{ url, type, sizeBytes }` gives the `url` for `create_social_post`.
     Errors: 400 type/size mismatch (fix and retry the same URL), 401 expired
     (mint a new one), 409 already used, 413 over the limit. Never route a local
     file through a third-party host to get a public link.
3. `create_social_post` — omit `publishAt` to save a draft. A scheduled post
   publishes on real accounts, so **confirm caption, media, accounts and time
   with the user first**.
4. `list_social_posts`, `reschedule_social_post`, `delete_social_post` to review
   and change them.
5. Posting by hand: `create_social_post({ …, publishAt, manual: true })` tracks a
   post the user publishes themselves (the scheduler never posts it; state
   `posted_manually`). `mark_social_post_manual({ groupId | postId, releaseUrl?, releaseUrls? })`
   switches an existing draft/queued/errored post to that state. Each link lands
   only on the post of its own platform (an Instagram link never on Threads).
   Instagram/Threads/YouTube/TikTok posts are then found on the account (by link, else
   caption or title and time — incl. Instagram's auto-share to Threads) and turn `published`, so
   their views count in `get_social_stats`; until then they add no views.
   A post made on a connected Instagram/Threads/YouTube/Facebook/TikTok account with no
   Slashloop post at all is found too (each account is listed every ~30 min,
   the first time back 30 days) and shows as its own `published` group with
   `discovered: true`, tracked like any other. A `posted_manually` post created
   later for it takes that post over instead of adding a second one.
   TikTok: a draft sent to the inbox takes its video's link once posted, also
   when the user uploaded the video by hand with the same caption. A TikTok
   account with `insights: "unavailable"` in `list_social_accounts` cannot be
   listed until the user reconnects it in the web app.
   `list_social_posts` returns at most `limit` groups (default 50); narrow it with
   `state` (e.g. `["queued"]`) and `lane`, or page with `truncated.nextFrom`.
6. Instagram Trial Reels (shown to non-followers first, on the profile only once
   they graduate): `list_social_accounts` reports per Instagram account
   `trialReels.eligible` — detected automatically from the account (200+
   followers for Business/Creator, 1,000+ for personal; `unknown` until the
   count is read, a few minutes after connecting). Pass `trialReel: true`
   (optional `trialGraduation`: `SS_PERFORMANCE` default, or `MANUAL`) to
   `create_social_post` for a single-video post; an ineligible Instagram
   account is skipped with its reason, other platforms ignore the flag.
   `set_social_post_trial_reel({ groupId | postId, trialReel })` switches a
   draft/queued post on or off; `list_social_posts` marks such posts `trialReel: true`.

## Lanes and rotation

A **lane** is a group of accounts that post the same video at the same minute
(e.g. a persona's Instagram, YouTube and Pinterest). Lanes are set with tags:

- `tag_social_account({ integrationId, tags })` replaces an account's tags.
  Vocabulary: `lane:<name>` (one per account) and `primary` (one per lane; the
  lead account, needs a lane tag). Only the connecting user, or the owner of a
  workspace the account is shared through, may tag (`not_owner` otherwise).
  Other errors: `invalid_tag`, `primary_needs_lane`, `lane_has_primary`.
  Untagged accounts are never planned.
- `set_rotation({ name, lanes, anchorMonday, periodDays?, timezone? })` saves
  an ordered lane list. `anchorMonday` is a `YYYY-MM-DD` Monday that starts week
  0 (default 7-day period, `America/New_York`). Video `v` of a day goes to
  `lanes[(v - 1 - week) mod L]`, so each week every lane takes a different video
  slot. Read `warnings` — a lane nobody is tagged into, or without a primary,
  hands its videos to the next lane.
- `plan_rotation({ rotation, from, days, slots })` is **read-only**. `slots` are
  the local `HH:MM` post times (their count is videos per day, slot i is video
  i+1). It returns `rows` (one per account per video, with `lane`, `role`
  `primary`/`repost`, and a shared UTC `publishAt` per lane) and `problems`.

**Call `plan_rotation` before scheduling a week.** Surface `problems` to the
user: a lane whose primary is `reconnect_needed`/`disabled` passes its video to
the next lane with a healthy primary, skipped accounts need a reconnect in the
web app, and a duplicate connection of the same platform account posts once.

**Lane questions and lane posts.** When the user asks which account is in which
lane, call `list_social_accounts` once and print its `lanes` block as a short
table (lane, primary, members; list `untagged` accounts as "no lane"). When the
user names a lane for a post, call `create_social_post({ lane, ... })` instead of
listing ids: it posts to every active account in that lane at once (pass exactly
one of `lane` or `integrationIds`). `lane_not_found` means no account carries
that tag; `lane_unhealthy` means the lane's primary needs a reconnect, so tell the
user rather than switching lanes. Pinterest members still need
`settings[integrationId].boardId`.
After the user confirms the plan, call `create_social_post` once per row:

```
create_social_post({ integrationIds: [row.integrationId], publishAt: row.publishAt,
                     content, media })
```

Use the same content and media for every row of the same `date` + `video`. The
planner never creates posts; do not re-time rows, as lane members are meant to
publish in the same minute.
