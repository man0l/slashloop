// Public surface of the social scheduler library. Consumers (api/social.ts,
// the cron routes) build a SocialConfig from env and call these — nothing in
// the library reads process.env or global bindings itself.

export * from './types.js';
export { BadBodyError, ReconnectError, RefreshTokenError, connectFailureReason } from './errors.js';
export { createRegistry, getProvider } from './registry.js';
export { signOAuthState, verifyOAuthState } from './oauth-state.js';
export { visibleOwnerIds, managedOwnerIds, isInvitedMember } from './visibility.js';
export { socialEngineTick, socialRefreshScan, type TickOptions, type TickReport, type RefreshReport } from './engine.js';
export { socialManualLookupTick, lookupInterval, type ManualLookupReport } from './manual-lookup.js';
export { socialProfileSyncTick, type ProfileSyncReport } from './profile-sync.js';
export { socialCommentDmTick, type CommentDmReport } from './comment-dm.js';
export { socialDiscoveryTick, type DiscoveryReport } from './discovery.js';
export { socialMetricsTick, metricsInterval, nextMetricsAt, type MetricsReport, type MetricsTickOptions } from './metrics.js';
export * as socialStore from './store.js';
export { setPostThumbnail, type SetThumbnailOutcome, type ThumbnailResult, type ThumbnailStatus } from './thumbnail.js';
