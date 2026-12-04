export const FIRST_TASKS = Object.freeze({
  email: {
    label: 'Email and meetings',
    description: 'Find important mail and see what is next on your calendar.',
    connector: 'Google',
    prompt: 'Show my latest emails and upcoming calendar events.',
  },
  code: {
    label: 'Review code work',
    description: 'See open pull requests and reviews that need attention.',
    connector: 'GitHub',
    prompt: 'Show my open pull requests and stale reviews.',
  },
  tasks: { label: 'Plan my tasks', description: 'See the open work in your task list.', connector: 'Todoist or Notion', prompt: 'Show my open tasks.' },
});
