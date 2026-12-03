import { trustedGoogleEmail } from './googleProfile.js';
export const RECENT_AUTH_SECONDS = 5 * 60;
export function recentlyAuthenticated(authTime, now = Date.now()) {
  const age = Math.floor(now / 1000) - authTime;
  return Number.isSafeInteger(authTime) && age >= 0 && age <= RECENT_AUTH_SECONDS;
}
export async function linkVerifiedIdentity({ userId, profile, authTime, expectedGoogleId }, store) {
  if (!recentlyAuthenticated(authTime)) throw new Error('Sign in again before changing your Google connection');
  const email = trustedGoogleEmail(profile);
  if (!email || typeof profile.id !== 'string' || !profile.id) throw new Error('Google identity is not verified');
  return store.linkVerifiedGoogleIdentity(userId, profile.id, email, expectedGoogleId ?? null);
}
