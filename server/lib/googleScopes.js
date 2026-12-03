const scope = name => `https://www.googleapis.com/auth/${name}`;
export const GOOGLE_CAPABILITIES = Object.freeze({
  read: [scope('gmail.readonly'), scope('calendar.events.owned.readonly')],
  'gmail-send': [scope('gmail.send')],
  'gmail-draft': [scope('gmail.compose')],
  'gmail-archive': [scope('gmail.modify')],
  'calendar-write': [scope('calendar.events.owned')],
});
export function googleScopes(capability = 'signin') {
  const identity = ['openid', 'email', 'profile'];
  if (capability === 'signin') return identity;
  if (!Object.hasOwn(GOOGLE_CAPABILITIES, capability)) throw new Error('Unknown Google permission request');
  return [...new Set([...identity, ...GOOGLE_CAPABILITIES.read, ...GOOGLE_CAPABILITIES[capability]])];
}
