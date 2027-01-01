/**
 * The single status/* transition primitive, and the accepted-on-dispatch step
 * built on it (DD-018).
 *
 * Every deterministic status change (PR lifecycle, needs-info, accepted) is the
 * same operation: set one status/* value so exactly one status/* label remains,
 * do nothing when it is already there, and optionally refuse to move an item
 * off a later lifecycle value. This module is that operation once. It reasons
 * about labels through the adapter interface only (get_item_labels, label_item,
 * unlabel_item) and imports no adapter internals, so both the pipeline and the
 * lifecycle transitions can use it.
 */

import { enforceSingleStatus, resolveVocabulary } from './labels.js';

/** The status/* value a successful dispatch applies. */
export const ACCEPTED_STATUS_VALUE = 'accepted';

/**
 * Later lifecycle values an accepted transition must never regress: the work
 * has already moved past acceptance. needs-info and blocked are not listed, so
 * a dispatch replaces them.
 */
export const ACCEPTED_NO_REGRESS_VALUES = ['in-progress', 'in-review', 'awaiting-release', 'in-beta', 'released'];

/**
 * Resolve the namespaced `status/<value>` label string for a vocabulary value.
 *
 * @param {object} config
 * @param {string} value
 * @returns {string}
 */
export function statusLabel(config, value) {
  return `${resolveVocabulary(config).status_namespace}/${value}`;
}

/**
 * Apply one status/* value to an item: remove any other status/* label, then
 * apply this one (enforceSingleStatus). Idempotent, and never regresses an item
 * already carrying one of `noRegress`.
 *
 * @param {object} config
 * @param {object} adapter - must implement get_item_labels, label_item, unlabel_item
 * @param {object} event   - { repo, number, url } shape (Normalized Event or subset)
 * @param {string} value   - bare status value, e.g. "awaiting-release"
 * @param {object} [opts]
 * @param {string[]} [opts.noRegress] - bare status values that must be left in place
 * @returns {Promise<boolean>} true if a label mutation occurred
 */
export async function applyStatus(config, adapter, event, value, { noRegress = [] } = {}) {
  const label = statusLabel(config, value);
  const laterLabels = new Set(noRegress.map((v) => statusLabel(config, v)));

  const currentLabels = await adapter.get_item_labels(config, event);
  if (currentLabels.some((l) => laterLabels.has(l))) {
    return false;
  }

  const { toRemove, toApply } = enforceSingleStatus(config, currentLabels, [label]);
  const present = currentLabels.includes(label);
  // Already the only status/* label: nothing to do. Present beside another
  // status/*: drop the others and leave the target in place.
  if (present && toRemove.length === 0) {
    return false;
  }
  for (const stale of toRemove) {
    await adapter.unlabel_item(config, event, stale);
  }
  if (!present) {
    await adapter.label_item(config, event, toApply);
  }
  return true;
}

/**
 * True when a dispatch() result array holds at least one dispatcher that
 * returned a task id: the same test that decides whether a task is recorded.
 *
 * @param {Array|null|undefined} dispatchResults
 * @returns {boolean}
 */
export function dispatchSucceeded(dispatchResults) {
  return Array.isArray(dispatchResults) && dispatchResults.some((entry) => Boolean(entry?.result?.id));
}

/**
 * Apply status/accepted after a successful dispatch. Independent of
 * config.auto_label: acceptance is a fact about the dispatch, not an intake
 * suggestion. A label failure only warns and never throws, so it cannot change
 * the dispatch result, the queue record or a CLI resolution.
 *
 * @param {object} config
 * @param {object} event
 * @param {() => Promise<object>|object} getAdapter - called inside the guard so a load failure also only warns
 * @param {Array|null} dispatchResults
 * @returns {Promise<boolean>} true when the label was applied
 */
export async function applyAcceptedOnDispatch(config, event, getAdapter, dispatchResults) {
  if (!dispatchSucceeded(dispatchResults)) {
    return false;
  }
  const eventId = event?.id ?? '(unknown)';
  try {
    if (!resolveVocabulary(config).status_values.includes(ACCEPTED_STATUS_VALUE)) {
      console.warn(
        `[status] "${ACCEPTED_STATUS_VALUE}" is not in labels.status_values; ` +
        `status not applied for event ${eventId}`,
      );
      return false;
    }
    const adapter = await getAdapter();
    return await applyStatus(config, adapter, event, ACCEPTED_STATUS_VALUE, {
      noRegress: ACCEPTED_NO_REGRESS_VALUES,
    });
  } catch (e) {
    console.warn(`[status] accepted status not applied for event ${eventId}: ${e.message}`);
    return false;
  }
}
