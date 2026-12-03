// Earliest time a post may be scheduled or moved to (SLA-1832).
//
// The engine publishes every QUEUE row whose publish_date has passed on its
// next tick, so a time in the past (a calendar drag onto an earlier day keeps
// the time of day: 03:00 dropped on today at 16:00) publishes at once. Every
// write that sets a publish date for the auto-poster must land at least
// MIN_LEAD_SECONDS ahead plus one engine tick, so the user can still undo it
// before it goes out.
//
// Posted-manually rows are exempt on create (a past time logs a post already
// made); a reschedule is held to the window whatever the group's state.

/** The engine rides the worker's *\/2 cron (wrangler.jsonc, api/cron/social.ts). */
export const ENGINE_TICK_SECONDS = 120;
export const MIN_LEAD_SECONDS = 120;
export const PUBLISH_LEAD_SECONDS = MIN_LEAD_SECONDS + ENGINE_TICK_SECONDS;

/** Epoch seconds: the earliest publish date accepted at `nowMs`. */
export function earliestPublishDate(nowMs: number): number {
  return Math.floor(nowMs / 1000) + PUBLISH_LEAD_SECONDS;
}

export type PublishDateProblem = { error: 'time_in_past'; message: string; earliest: number };

/** null when `publishDate` (epoch seconds) is far enough ahead, else the error to answer. */
export function publishDateProblem(publishDate: number, nowMs: number): PublishDateProblem | null {
  const earliest = earliestPublishDate(nowMs);
  if (publishDate >= earliest) return null;
  return {
    error: 'time_in_past',
    message: `That time is in the past or too soon. Pick a time at least ${PUBLISH_LEAD_SECONDS / 60} minutes from now; the scheduler would publish it on its next run.`,
    earliest,
  };
}
