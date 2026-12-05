// What to tell the user after a draft is approved, and whether the editor may be
// cleared. The server answers ok with posted:false when publishing did not work,
// so only posted:true may be shown as published.
export function approveOutcome(postNow, responseOk, data) {
  if (!responseOk || !data?.ok) {
    const reason = data?.error ? ` ${data.error}` : '';
    return { done: false, message: `${postNow ? 'Not posted.' : 'Not saved.'} Your draft is still here.${reason}` };
  }
  if (!postNow) return { done: true, message: '✓ Saved to voice profile' };
  if (data.posted) return { done: true, message: '✓ Posted to LinkedIn' };
  return { done: false, message: 'Publishing was not confirmed. Check LinkedIn before trying again. Your draft is still here, and a copy is in Saved posts.' };
}
