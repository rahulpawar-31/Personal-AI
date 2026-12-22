// A timeout is not proof that an external write failed. Never retry an unknown
// outcome automatically: inspect the provider first, or wait for a late receipt.
export const ACTION_EXECUTION_TIMEOUT_MS = 120_000;
export const ABANDONED_EXECUTION_MS = 10 * 60_000;
export const UNKNOWN_ACTION_RESULT = {
  outcomeUnknown: true,
  error: 'The outcome could not be confirmed. The request may still finish later. Check the connected service and wait for it to settle before making another request.',
};

export function executionTimeout(promise, ms = ACTION_EXECUTION_TIMEOUT_MS) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Execution outcome unknown');
      error.code = 'EXECUTION_TIMEOUT';
      reject(error);
    }, ms);
  });
  return Promise.race([promise, timedOut]).finally(() => clearTimeout(timer));
}
