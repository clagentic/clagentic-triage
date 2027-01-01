/**
 * Retry schedule for an assessment the model never made (the call failed).
 *
 * Such a queue entry is not a judgment: the poll assesses it again with a
 * growing wait, and only after the last attempt does it stay for a person.
 */

/** queue_reason of a pending entry whose model call failed. */
export const ASSESSMENT_FAILED_REASON = 'assessment_failed';

/** Wait after the first failed attempt; it doubles up to the maximum. */
export const ASSESSMENT_FIRST_WAIT_MS = 5 * 60_000;
export const ASSESSMENT_MAX_WAIT_MS = 60 * 60_000;

/** Attempts in all, the first one included. */
export const ASSESSMENT_MAX_ATTEMPTS = 12;

/**
 * The retry record to store after a failed attempt.
 *
 * @param {number} attempts - failed attempts so far, this one included
 * @returns {{ attempts: number, next_at: string|null }} next_at is null at the limit
 */
export function nextRetry(attempts) {
  if (attempts >= ASSESSMENT_MAX_ATTEMPTS) {
    return { attempts, next_at: null };
  }
  const wait = Math.min(ASSESSMENT_FIRST_WAIT_MS * 2 ** (attempts - 1), ASSESSMENT_MAX_WAIT_MS);
  return { attempts, next_at: new Date(Date.now() + wait).toISOString() };
}

/**
 * True when the queue entry is to be assessed again now.
 *
 * @param {object} item - queue item
 * @returns {boolean}
 */
export function isRetryDue(item) {
  return item.status === 'pending'
    && item.queue_reason === ASSESSMENT_FAILED_REASON
    && Date.parse(item.retry?.next_at ?? '') <= Date.now();
}
