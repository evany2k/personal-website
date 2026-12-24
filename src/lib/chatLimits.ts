// Limits that keep a single visitor from using up the AI quota.
// Shared by the chat page and the API route.

/** Longest message a visitor can send (characters). */
export const MAX_MESSAGE_LENGTH = 2000;

/** How many recent messages are sent to the model. Older ones are dropped. */
export const MAX_HISTORY_MESSAGES = 20;

/** Total size of the history sent to the model (characters). Oldest messages are dropped first. */
export const MAX_HISTORY_LENGTH = 24_000;

/** Longest reply the model can generate (tokens). */
export const MAX_OUTPUT_TOKENS = 2048;
