// What to tell the user after a draft is approved, and whether the editor may be
// cleared. The server answers ok with posted:false when publishing did not work,
// so only posted:true may be shown as published. It publishes before it replies,
// so only a refused request (4xx) proves that nothing went out.
const UNCONFIRMED = 'Publishing was not confirmed. Check LinkedIn before trying again. Your draft is still here.';

export function approveOutcome(postNow, status, data) {
  const succeeded = status >= 200 && status < 300 && data?.ok;
  if (succeeded) {
    if (!postNow) return { done: true, message: '✓ Saved to voice profile' };
    if (data.posted) return { done: true, message: '✓ Posted to LinkedIn' };
    return { done: false, message: UNCONFIRMED };
  }
  const reason = data?.error ? ` ${data.error}` : '';
  if (!postNow) return { done: false, message: `Not saved. Your draft is still here.${reason}` };
  const refused = status >= 400 && status < 500;
  return { done: false, message: `${refused ? 'Not posted. Your draft is still here.' : UNCONFIRMED}${reason}` };
}
