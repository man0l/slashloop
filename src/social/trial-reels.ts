// Instagram Trial Reels (SLA-1949): a Reel published as a trial is shown to
// non-followers first; it joins the profile and followers' feeds only when it
// graduates. The Graph API takes it as `trial_params` on the REELS container
// (developers.facebook.com, IG User Media, Dec 2025).
//
// Eligibility is discovered, never configured: Meta opens trials to public
// accounts with 200+ followers when professional (Business/Creator — every
// account Instagram Login can connect) and 1,000+ when personal. The follower
// count and account_type come from /me on connect, token refresh and the
// profile sync, and are stored on the integration (0038 migration).

import type { MediaContent, SocialIntegrationRow } from './types.js';

export const TRIAL_MIN_FOLLOWERS_PROFESSIONAL = 200;
export const TRIAL_MIN_FOLLOWERS_PERSONAL = 1000;

/** MANUAL = the account graduates it by hand in the app; SS_PERFORMANCE =
 *  Instagram graduates it on its own when it performs well with non-followers. */
export const TRIAL_GRADUATIONS = ['SS_PERFORMANCE', 'MANUAL'] as const;
export type TrialGraduation = (typeof TRIAL_GRADUATIONS)[number];
export const DEFAULT_TRIAL_GRADUATION: TrialGraduation = 'SS_PERFORMANCE';

const PROFESSIONAL_TYPES = new Set(['BUSINESS', 'MEDIA_CREATOR', 'CREATOR']);

export interface TrialEligibility {
  eligible: boolean;
  /** 'eligible' | 'not_instagram' | 'unknown' (followers not read yet) | 'too_few_followers'. */
  reason: 'eligible' | 'not_instagram' | 'unknown' | 'too_few_followers';
  followers: number | null;
  accountType: string | null;
  minFollowers: number | null;
}

type EligibilityRow = { provider: string } & Partial<Pick<SocialIntegrationRow, 'followers' | 'account_type'>>;

/** Follower floor for an Instagram account_type (personal unless known professional). */
export function trialMinFollowers(accountType: string | null | undefined): number {
  return PROFESSIONAL_TYPES.has(String(accountType ?? '').toUpperCase()) ? TRIAL_MIN_FOLLOWERS_PROFESSIONAL : TRIAL_MIN_FOLLOWERS_PERSONAL;
}

export function trialEligibility(row: EligibilityRow): TrialEligibility {
  const followers = row.followers ?? null;
  const accountType = row.account_type ?? null;
  if (row.provider !== 'instagram') return { eligible: false, reason: 'not_instagram', followers, accountType, minFollowers: null };
  const minFollowers = trialMinFollowers(accountType);
  if (followers === null) return { eligible: false, reason: 'unknown', followers, accountType, minFollowers };
  const eligible = followers >= minFollowers;
  return { eligible, reason: eligible ? 'eligible' : 'too_few_followers', followers, accountType, minFollowers };
}

/** settings.trialReel as stored on a post row: true, or false/absent. */
export function wantsTrialReel(settings: Record<string, unknown> | undefined): boolean {
  return settings?.trialReel === true;
}

export function trialGraduation(settings: Record<string, unknown> | undefined): TrialGraduation {
  const value = String(settings?.trialGraduation ?? '').toUpperCase();
  return (TRIAL_GRADUATIONS as readonly string[]).includes(value) ? (value as TrialGraduation) : DEFAULT_TRIAL_GRADUATION;
}

/**
 * Why this account/post cannot go out as a trial Reel, or null when it can.
 * A trial is a single-video Reel only — Meta refuses trial_params on images
 * and carousels.
 */
export function trialReelProblem(row: EligibilityRow & { profile?: string | null }, media: Array<Pick<MediaContent, 'type'>>): string | null {
  const handle = row.profile ? `@${row.profile}` : 'this account';
  const status = trialEligibility(row);
  if (status.reason === 'not_instagram') return 'Trial Reels are an Instagram feature';
  if (status.reason === 'unknown') return `Trial Reels: the follower count of ${handle} has not been read yet — try again in a few minutes`;
  if (status.reason === 'too_few_followers') {
    return `Trial Reels need ${status.minFollowers}+ followers for this account type (${handle} has ${status.followers})`;
  }
  if (media.length !== 1 || media[0].type !== 'video') return 'Trial Reels must be a single video';
  return null;
}
