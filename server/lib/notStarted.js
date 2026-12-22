// An action that stopped before asking any outside service to change something.
// Only these may be recorded as a definite failure; any other error could follow
// a write that went through, so its outcome stays unknown.
//
// Not enumerable on results, so it never reaches a response or a saved row.
export const stoppedResult = (error) => Object.defineProperty({ error }, 'notStarted', { value: true });
export const stoppedError = (message) => Object.assign(new Error(message), { notStarted: true });
