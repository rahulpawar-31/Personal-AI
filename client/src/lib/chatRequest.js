// A deliberate new submission gets a new ID. Transport/auth retries carry this
// exact immutable payload, including the original history and chat engine.
export function createChatSubmission({ message, history, agent, userId }, uuid = () => crypto.randomUUID()) {
  return { requestId: uuid(), message, history: structuredClone(history), agent, userId };
}

export function canRetryChat(error) {
  return error?.code === 'REQUEST_IN_PROGRESS' || error?.name === 'AbortError'
    || error instanceof TypeError || error?.code === 'CHAT_STREAM_INTERRUPTED'
    || (!error?.code && error?.httpStatus >= 500);
}
