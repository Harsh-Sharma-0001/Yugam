/**
 * Canonical Redis key prefixes & account suspension helpers shared across microservices (Concern 5).
 */
export const USER_SESSIONS_KEY_PREFIX = "user_sessions:";
export const LEGACY_USER_SESSIONS_KEY_PREFIX = "userSessions:";
export const USER_SUSPENDED_KEY_PREFIX = "user:suspended:";

export function isUserAccountSuspended(user) {
  return Boolean(user && (user.isSuspended === true || user.status === "suspended"));
}
