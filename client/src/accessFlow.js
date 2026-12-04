export function inviteTokenFromHash(hash = '') {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('invite');
  return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) ? token : null;
}
export const setupGoalKey = (id) => `devos_setup_goal_${id}`;
export const setupStageKey = (id) => `devos_setup_stage_${id}`;
