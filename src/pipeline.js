/**
 * Pipeline orchestrator for clagentic:triage.
 *
 * Runs the full event → enrich → assess → route → approval gate → dispatch
 * pipeline (ARCHITECTURE.md). Two entry points:
 *
 *   processEvent(config, event, adapter)  — single event; never throws
 *   runPipeline(config, events, adapter)  — batch; collects results + errors
 *
 * Design decisions respected:
 *   DD-001: HITL gate; confidence threshold; auto_approve opt-in per action class
 */

import { enrich } from './enricher.js';
import { assess } from './assessor.js';
import { preFilter, noiseAssessment } from './assessors/pre_filter.js';
import { route } from './router.js';
import { enqueue, readAll, completeItem, rewriteFailedItem, markItem } from './queue.js';
import { ASSESSMENT_FAILED_REASON, nextRetry, isRetryDue } from './assessment_retry.js';
import { dispatch } from './dispatchers/index.js';
import { runHooks } from './hooks/index.js';
import { runBackfill } from './backfill.js';
import { recordTask } from './task_index.js';
import { enforceSingleStatus, resolveVocabulary, isStatusLabel } from './labels.js';
import {
  resolveQueueReason,
  NEEDS_INFO_VALUE,
  processAwaitingInfoItems,
  isAwaitingInfoVerdict,
  qualifyingReplyFrom,
  consumedCommentMarker,
  foldCommentsIntoEvent,
  personWroteSince,
} from './awaiting_info.js';
import { applyStatus, applyAcceptedOnDispatch } from './status_transition.js';

// ---------------------------------------------------------------------------
// Single-action execution (T7, lr-f0f2: extracted so classes[] can loop it)
// ---------------------------------------------------------------------------

/**
 * The action classes an Assessment names, in order. A legacy singular
 * suggested_action.class is a one-element list.
 *
 * @param {object} assessment
 * @returns {string[]}
 */
function _actionClasses(assessment) {
  const suggestedAction = assessment.suggested_action ?? {};
  if (Array.isArray(suggestedAction.classes)) {
    return suggestedAction.classes;
  }
  return typeof suggestedAction.class === 'string' ? [suggestedAction.class] : [];
}

/**
 * Execute exactly one action class described by an auto-approved Assessment
 * via the adapter.
 *
 * Dispatch map (per task spec):
 *   'respond'          → adapter.post_comment(config, event, body)
 *   'request_changes'  → adapter.request_changes(config, event, body)
 *   'approve'          → adapter.approve_pr(config, event)
 *   'close'            → adapter.close_item(config, event)
 *   'dispatch'         → no adapter call; treated as pending-queue item
 *   'escalate'         → no adapter call; treated as pending-queue item
 *
 * @param {object} config
 * @param {object} event       - Normalized Event
 * @param {object} assessment  - Assessment from assessor
 * @param {object} adapter     - Source adapter
 * @param {string} actionClass - Single action class to execute
 * @returns {Promise<{ action_taken: string | null, queue_reason: string | null, dispatch_results: Array|null }>}
 *   action_taken is the action class that was executed, or null if deferred to queue.
 *   queue_reason is set for 'dispatch' and 'escalate' classes.
 *   dispatch_results is set when the action class is 'dispatch' — per-dispatcher outcomes.
 */
async function _executeSingleAction(config, event, assessment, adapter, actionClass) {
  const body = assessment.suggested_action.body ?? '';

  switch (actionClass) {
    case 'respond':
      await adapter.post_comment(config, event, body);
      return { action_taken: 'respond', queue_reason: null, dispatch_results: null };

    case 'request_changes':
      await adapter.request_changes(config, event, body);
      return { action_taken: 'request_changes', queue_reason: null, dispatch_results: null };

    case 'approve':
      await adapter.approve_pr(config, event);
      return { action_taken: 'approve', queue_reason: null, dispatch_results: null };

    case 'close':
      await adapter.close_item(config, event);
      return { action_taken: 'close', queue_reason: null, dispatch_results: null };

    case 'dispatch': {
      // Fire all configured dispatchers. dispatch() handles per-dispatcher errors
      // internally and never throws — failures are captured in the returned array.
      const dispatchResults = await dispatch(config, event, assessment);

      // Record each successful dispatcher's task_id -> origin mapping in the
      // durable side-index (src/task_index.js) so an inbound status-callback
      // (T3, lr-f848) can resolve "which issue does task X belong to" after
      // dispatch_results has scrolled out of the one-time queue entry. Recording
      // failures are non-fatal — the dispatch itself already succeeded.
      for (const entry of dispatchResults) {
        const taskId = entry.result?.id;
        if (!taskId) {
          continue; // dispatcher errored, or returned no id — nothing to index
        }
        try {
          await recordTask(config, {
            dispatcher: entry.name,
            task_id: taskId,
            task_url: entry.result?.url ?? null,
            event_id: event.id,
            repo: event.repo,
            number: event.number,
            event_url: event.url,
          });
        } catch (indexErr) {
          console.warn(`[pipeline] recordTask failed for dispatcher "${entry.name}": ${indexErr.message}`);
        }
      }

      return { action_taken: null, queue_reason: 'dispatch', dispatch_results: dispatchResults };
    }

    case 'escalate':
      return { action_taken: null, queue_reason: 'escalate', dispatch_results: null };

    default:
      // Unknown action class — treat as escalate.
      return { action_taken: null, queue_reason: 'escalate', dispatch_results: null };
  }
}

/**
 * Execute every action class named by an auto-approved Assessment, in order,
 * via the adapter (T7, lr-f0f2 — multi-action verdicts).
 *
 * A single verdict may name more than one class (e.g. ['respond', 'dispatch'])
 * so a comment, a status transition, and a link can be applied atomically for
 * one triage decision. Classes execute serially in the order the LLM listed
 * them — 'respond' before 'close' is the natural order for "comment then
 * close," and the LLM is instructed (assessor.js) not to pad the list, so
 * ordering is meaningful.
 *
 * 'dispatch' and 'escalate' both defer to the pending queue (no adapter call
 * beyond dispatch()'s own dispatcher fan-out) — if either appears alongside
 * an executable class (e.g. ['respond', 'dispatch']), the executable classes
 * still run immediately and the item is additionally queued for the
 * dispatch/escalate portion. The first queue_reason encountered wins if both
 * 'dispatch' and 'escalate' are somehow both present (LLM should never emit
 * both, but this is defensive rather than a hard failure).
 *
 * @param {object} config
 * @param {object} event       - Normalized Event
 * @param {object} assessment  - Assessment from assessor (suggested_action.classes[])
 * @param {object} adapter     - Source adapter
 * @returns {Promise<{ actions_taken: string[], queue_reason: string | null, dispatch_results: Array|null }>}
 *   actions_taken lists every class that executed an adapter action immediately.
 *   queue_reason is set if any class ('dispatch' or 'escalate') deferred to the queue.
 *   dispatch_results is set when 'dispatch' was among the classes.
 */
// Exported for direct unit testing only (tests/pipeline.test.js) — the module's
// public API surface for actual callers remains processEvent/runPipeline.
// Node's built-in test runner has no stable import-mock hook (see the
// hand-rolled shim this replaces for multi-action/label coverage), so testing
// these two functions directly against a spy adapter is more reliable than
// re-deriving their logic a second time in test-only code that can drift.
export async function _executeAction(config, event, assessment, adapter) {
  const classes = _actionClasses(assessment);

  const actionsTaken = [];
  let queueReason = null;
  let dispatchResults = null;

  for (const actionClass of classes) {
    const result = await _executeSingleAction(config, event, assessment, adapter, actionClass);
    if (result.action_taken !== null) {
      actionsTaken.push(result.action_taken);
    }
    if (result.queue_reason !== null && queueReason === null) {
      queueReason = result.queue_reason;
    }
    if (result.dispatch_results !== null) {
      dispatchResults = result.dispatch_results;
    }
  }

  return { actions_taken: actionsTaken, queue_reason: queueReason, dispatch_results: dispatchResults };
}

// ---------------------------------------------------------------------------
// Label application (single-status invariant, T7 lr-f0f2 / T2 lr-a192)
// ---------------------------------------------------------------------------

/**
 * Split a namespaced label into its axis name (the part before "/"), or null
 * for an unnamespaced label (e.g. a not_planned closure label).
 *
 * @param {string} label
 * @returns {string|null}
 */
function _axisOf(label) {
  const idx = label.indexOf('/');
  return idx === -1 ? null : label.slice(0, idx);
}

/**
 * Filter intake-suggestion labels (kind/*, priority/*, area/*, and any other
 * orthogonal axis — never status/*) down to only those axes the operator has
 * explicitly trusted via `config.label_auto_approve` (T10, lr-9e35).
 *
 * This is a per-axis trust gate, separate from and in addition to the
 * existing `resultStatus`/`config.auto_label` gate below: an operator may
 * trust `kind` suggestions (low blast radius — a wrong kind label is
 * cosmetic) while still holding `area` or `priority` suggestions for human
 * review. Per DD-001's posture, an axis absent from `label_auto_approve`
 * (the default: empty) is never auto-applied — the intake suggestion still
 * reaches the assessment/queue record for a human to apply manually via
 * `clagentic-triage review`/`approve`.
 *
 * status/* labels are exempt from this gate — they are not intake
 * suggestions, and their own trust boundary is the existing dispatched/
 * queued+auto_label gate in `_applyLabels`, unchanged by this filter.
 *
 * @param {object} config
 * @param {string[]} labels
 * @returns {string[]} labels whose axis is trusted, plus every status/* label
 *   (status labels are never filtered here)
 */
function _filterTrustedAxisLabels(config, labels) {
  const vocabulary = resolveVocabulary(config);
  const trustedAxes = Array.isArray(config.label_auto_approve) ? config.label_auto_approve : [];

  return labels.filter((label) => {
    if (isStatusLabel(label, vocabulary)) {
      return true; // status/* is gated elsewhere, not here.
    }
    const axis = _axisOf(label);
    if (axis === null) {
      // Unnamespaced label (e.g. a not_planned closure label like "wontfix") —
      // treated as always-trusted, matching pre-T10 behavior for these labels.
      return true;
    }
    return trustedAxes.includes(axis);
  });
}

/**
 * Apply labels to an event if the assessment includes labels and the relevant
 * label config is satisfied — enforcing the single-status invariant (exactly
 * one status/* label present after any transition, DD-012/T2) along the way.
 *
 * Labels are applied on auto-approved items unconditionally.
 * Labels are applied on queued items only when config.auto_label is true.
 *
 * Independent of the above (T10, lr-9e35): non-status intake-suggestion
 * labels (kind/*, priority/*, area/*) are further filtered down to only the
 * axes the operator has trusted via `config.label_auto_approve` — see
 * `_filterTrustedAxisLabels`. This applies to BOTH the dispatched and
 * auto_label-gated-queued paths; an untrusted axis is never auto-applied
 * regardless of the item's dispatch status, matching the task's explicit
 * "HITL until trusted per class" requirement. The full, untrusted label set
 * remains visible in `assessment.suggested_action.labels` on the queue
 * record for a human to apply manually.
 *
 * When the incoming labels include a status/* value, the item's live label
 * set is fetched (adapter.get_item_labels) and any other status/* label
 * currently present is removed (adapter.unlabel_item) BEFORE the new label is
 * applied — never the reverse order, so the item is never observed carrying
 * two status/* labels at once. Non-status labels (kind/*, priority/*, area/*)
 * pass through unaffected; enforceSingleStatus (src/labels.js) never touches
 * them.
 *
 * enforceSingleStatus throws RangeError if the incoming label set itself
 * already contains more than one status/* value — an assessment-construction
 * programmer error, not an adapter/network failure (lr-cf26). That case is
 * caught explicitly, right at the call site, rather than left to propagate to
 * processEvent's generic per-call-site `catch (labelErr)` handling: no labels
 * are applied or removed (fail-safe — the item is never mislabeled), and a
 * distinct warning identifies the single-status-invariant violation so it is
 * not indistinguishable in logs from a transient adapter error. Any other
 * error from this function still propagates unchanged.
 *
 * @param {object} config
 * @param {object} event
 * @param {object} assessment
 * @param {object} adapter
 * @param {'dispatched'|'queued'|'approved'} resultStatus - only 'queued' is
 *   gated by config.auto_label; 'approved' (operator approve/override from
 *   src/cli.js) and 'dispatched' apply unconditionally
 * @returns {Promise<boolean>} true when the label set was reconciled with the
 *   item (applied, or already present); false when nothing was eligible or the
 *   single-status check refused it. Callers record labels_applied_at on true.
 */
export async function _applyLabels(config, event, assessment, adapter, resultStatus) {
  const suggestedLabels = assessment.suggested_action?.labels;
  if (!Array.isArray(suggestedLabels) || suggestedLabels.length === 0) {
    return false;
  }

  // For queued items, only label if auto_label is explicitly enabled.
  if (resultStatus === 'queued' && !config.auto_label) {
    return false;
  }

  const labels = _filterTrustedAxisLabels(config, suggestedLabels);
  if (labels.length === 0) {
    return false;
  }

  const currentLabels = await adapter.get_item_labels(config, event);

  let toRemove;
  let toApply;
  try {
    ({ toRemove, toApply } = enforceSingleStatus(config, currentLabels, labels));
  } catch (err) {
    if (err instanceof RangeError) {
      // Malformed incoming labels (multiple status/* values at once) — fail
      // safe: apply/remove nothing rather than guess which status wins.
      console.warn(
        `[pipeline] _applyLabels: single-status invariant violated for event ` +
        `${event?.id ?? '(unknown)'}: ${err.message}`,
      );
      return false;
    }
    throw err;
  }

  for (const label of toRemove) {
    await adapter.unlabel_item(config, event, label);
  }
  if (toApply.length > 0) {
    await adapter.label_item(config, event, toApply);
  }
  return true;
}

/**
 * Apply the status/needs-info label to an item entering the `awaiting_info`
 * queue state (lr-910ca2), independent of `config.auto_label` — unlike
 * `_applyLabels`'s auto_label gate (which governs the assessor's own
 * *suggested* labels), this is a deterministic lifecycle-state label the
 * same way src/stale.js's own needs-info handling is: applying it is the
 * mechanism, not an intake suggestion a human opts into surfacing.
 *
 * Enforces the same single-status invariant _applyLabels does (removes any
 * other status/* label first) via the shared enforceSingleStatus helper —
 * this must never leave an item carrying two status/* labels at once.
 *
 * @param {object} config
 * @param {object} event
 * @param {object} adapter
 * @returns {Promise<void>}
 */
async function _applyNeedsInfoLabel(config, event, adapter) {
  await applyStatus(config, adapter, event, NEEDS_INFO_VALUE);
}

// ---------------------------------------------------------------------------
// Single-event processing
// ---------------------------------------------------------------------------

/**
 * Fetch an event's existing comments for folding into its first assessment.
 *
 * No API call when the provider reported zero comments (rate-limit sensitive,
 * see lr-b3a052); a count that is absent means unknown, so the thread is
 * fetched. A fetch failure degrades to an unfolded assessment: a missing
 * thread must not stop an issue from being triaged.
 *
 * @param {object} config
 * @param {object} event
 * @param {object} adapter
 * @returns {Promise<object[]>}
 */
export async function _fetchThread(config, event, adapter) {
  if (typeof adapter.list_comments !== 'function' || event.comment_count === 0) {
    return [];
  }
  try {
    return await adapter.list_comments(config, event);
  } catch (err) {
    console.warn(`[pipeline] list_comments failed for event ${event?.id ?? '(unknown)'}: ${err.message}`);
    return [];
  }
}

/**
 * A PipelineResult for an event on which nothing was executed or judged.
 *
 * @param {string} eventId
 * @param {'assessment_failed'|'skipped'} status
 * @param {object} [fields]
 * @returns {object}
 */
function _unjudged(eventId, status, fields = {}) {
  return {
    event_id: eventId,
    status,
    assessment: null,
    action_taken: null,
    actions_taken: [],
    queue_reason: null,
    dispatch_results: null,
    dispatched_at: null,
    error: null,
    ...fields,
  };
}

/** Run the configured hooks; a hook failure is a warning, never fatal. */
async function _runHooksSafely(config, event, assessment) {
  try {
    const hookResults = await runHooks(config, event, assessment);
    for (const r of hookResults) {
      if (r.error) {
        console.warn(`[pipeline] hook "${r.name}" failed: ${r.error}`);
      }
    }
  } catch (hookErr) {
    // runHooks itself should never throw, but guard defensively.
    console.warn(`[pipeline] runHooks threw unexpectedly: ${hookErr.message}`);
  }
}

/**
 * Process a single event through the full pipeline.
 *
 * Never throws — all errors are captured as PipelineResult with status='error'.
 *
 * An immediately executed verdict writes an 'executing' queue record first and
 * completes it afterwards. 'executing' means the intent was recorded before the
 * action; the action may or may not have run. A crash between the intent write
 * and the action leaves the event skipped (at-most-once: the action is never repeated).
 *
 * A failed model call gives status 'assessment_failed': nothing is executed or
 * labelled, and hooks run only when no retry is left. A retry rewrites its item
 * before any hook, label or action: when the item was resolved by someone else the
 * status is 'skipped', and when the write fails nothing is done and the item stays
 * as it was.
 *
 * @param {object} config
 * @param {object} event    - Normalized Event from adapter
 * @param {object} adapter  - Source adapter
 * @param {object} [opts]
 * @param {object[]} [opts.comments] - Already-fetched thread (oldest first); skips the list_comments call
 * @param {string|null} [opts.reassessedFrom] - Id of the earlier queue item this assessment follows up
 * @param {object|null} [opts.retryOf] - 'assessment_failed' item to assess again; it is rewritten, not appended to
 * @param {boolean} [opts.queueFailure] - false records nothing when the model call fails
 * @returns {Promise<object>} PipelineResult
 */
export async function processEvent(config, event, adapter, {
  comments = null, reassessedFrom = null, retryOf = null, queueFailure = true,
} = {}) {
  const eventId = event?.id ?? '(unknown)';
  const record = (item) => (retryOf ? rewriteFailedItem(config, retryOf.id, item) : enqueue(config, item));

  try {
    // Stage 0: fold the issue's existing comments into the body, so a first-time
    // assessment sees information supplied in a comment (not only the body).
    // list_comments is skipped when the provider reports no comments.
    const thread = comments ?? (await _fetchThread(config, event, adapter));
    // Taken before any action runs: a comment the action itself posts is not consumed input.
    const consumedComment = consumedCommentMarker(thread);
    const assessableEvent = thread.length > 0 ? foldCommentsIntoEvent(event, thread) : event;

    // Stage 1: Enrich
    const enrichedForAssess = await enrich(config, assessableEvent, adapter);
    // The queued record keeps the unfolded body; a later re-assessment folds the live thread once.
    const enrichedEvent = thread.length > 0 ? { ...enrichedForAssess, body: event.body } : enrichedForAssess;
    const assessInput = enrichedForAssess;

    // Stage 1.5: Pre-filter (tier-1 cheap noise check, optional)
    // Failures inside preFilter() degrade to pass-through — no extra handling needed here.
    let assessment;
    if (config.pre_filter?.enabled) {
      const pfResult = await preFilter(config, assessInput);
      if (pfResult.noise === true) {
        console.log(`[pipeline] pre-filter: noise detected — skipping main assessor (event=${eventId})`);
        assessment = noiseAssessment(enrichedEvent, pfResult);
      }
    }

    // Stage 2: Assess (skipped when pre-filter already produced an assessment)
    if (!assessment) {
      assessment = await assess(config, assessInput);
    }

    const failed = Boolean(assessment.assessment_failed);
    if (failed && !queueFailure) {
      return _unjudged(eventId, 'assessment_failed', { assessment });
    }
    const retry = failed ? nextRetry((retryOf?.retry?.attempts ?? 0) + 1) : null;

    // Stage 2.5: Run hooks (fire-and-forget; failures are warnings, never fatal).
    // A retry runs them only once its item is rewritten, and a failed call only
    // when no retry is left.
    if (!retryOf && !failed) {
      await _runHooksSafely(config, enrichedEvent, assessment);
    }

    // A failed call never reaches the router: nothing executes, whatever auto_approve says.
    if (failed) {
      try {
        await record({
          event: enrichedEvent,
          assessment,
          queue_reason: ASSESSMENT_FAILED_REASON,
          retry,
          reassessed_from: reassessedFrom,
        });
      } catch (queueErr) {
        if (queueErr.code === 'already_resolved') {
          return _unjudged(eventId, 'skipped');
        }
        console.warn(`[pipeline] enqueue failed for event ${eventId}: ${queueErr.message}`);
        return _unjudged(eventId, 'assessment_failed', { assessment, queue_reason: ASSESSMENT_FAILED_REASON });
      }
      if (retry.next_at === null) {
        await _runHooksSafely(config, enrichedEvent, assessment);
      }
      return _unjudged(eventId, 'assessment_failed', { assessment, queue_reason: ASSESSMENT_FAILED_REASON });
    }

    // Stage 3: Route — apply HITL gate (DD-001)
    const { should_dispatch, queue_reason: defaultQueueReason } = route(config, assessment);

    if (!should_dispatch) {
      // lr-910ca2: reclassify to 'awaiting_info' when the verdict itself is
      // the parking reason (a clarifying-question 'respond' mixed with a
      // class that didn't clear auto_approve, e.g. ['respond', 'dispatch']).
      // Distinguishing this from the generic 'awaiting_approval' is what lets
      // runPipeline wake the item back up on a reply instead of leaving it
      // permanently skipped — see src/awaiting_info.js.
      const queue_reason = resolveQueueReason(assessment, defaultQueueReason);

      // Queued for human review (or escalate/dispatch that always queue).
      // Labels: normal auto_label-gated labels apply as before; the
      // status/needs-info label additionally applies unconditionally for an
      // awaiting_info item, consistent with src/stale.js's existing use of
      // the same label for the same lifecycle state.
      const applyQueuedLabels = async () => {
        let appliedAt = null;
        try {
          if (await _applyLabels(config, event, assessment, adapter, 'queued')) {
            appliedAt = new Date().toISOString();
          }
          if (queue_reason === 'awaiting_info') {
            await _applyNeedsInfoLabel(config, event, adapter);
          }
        } catch (labelErr) {
          // Label failure on a queued item is non-fatal; log and continue.
          console.warn(`[pipeline] label_item failed for event ${eventId}: ${labelErr.message}`);
        }
        return appliedAt;
      };
      const labelsAppliedAt = retryOf ? null : await applyQueuedLabels();

      try {
        await record({
          event: enrichedEvent,
          assessment,
          queue_reason,
          reassessed_from: reassessedFrom,
          consumed_comment: consumedComment,
          labels_applied_at: labelsAppliedAt,
        });
      } catch (queueErr) {
        if (queueErr.code === 'already_resolved') {
          return _unjudged(eventId, 'skipped');
        }
        // Queue write failure is non-fatal; log and continue so the event is
        // still reflected in the returned result.
        console.warn(`[pipeline] enqueue failed for event ${eventId}: ${queueErr.message}`);
        if (retryOf) {
          return _unjudged(eventId, 'error', { error: `queue record write failed: ${queueErr.message}` });
        }
      }

      if (retryOf) {
        await _runHooksSafely(config, enrichedEvent, assessment);
        const appliedAt = await applyQueuedLabels();
        if (appliedAt !== null) {
          try {
            await markItem(config, retryOf.id, { labels_applied_at: appliedAt });
          } catch (queueErr) {
            console.warn(`[pipeline] could not mark labels on ${retryOf.id} for event ${eventId}: ${queueErr.message}`);
          }
        }
      }

      return {
        event_id: eventId,
        status: 'queued',
        assessment,
        action_taken: null,
        actions_taken: [],
        queue_reason,
        dispatch_results: null,
        dispatched_at: null,
        error: null,
      };
    }

    // Stage 4: Dispatch — execute the adapter action(s).
    //
    // Intent first: a resolved 'executing' record carrying the consumed-comment
    // marker is written BEFORE the action runs and completed after it. If a
    // post-action write fails, the record still marks the thread consumed, so a
    // later poll cannot re-execute the same reply. If the intent cannot be
    // written, nothing runs: the throw below becomes this event's error result.
    let intent;
    try {
      intent = await record({
        event: enrichedEvent,
        assessment,
        queue_reason: null,
        reassessed_from: reassessedFrom,
        consumed_comment: consumedComment,
        resolved_status: 'executing',
        resolved_action: _actionClasses(assessment).join(','),
      });
    } catch (queueErr) {
      if (queueErr.code === 'already_resolved') {
        return _unjudged(eventId, 'skipped');
      }
      if (retryOf) {
        console.warn(`[pipeline] enqueue failed for event ${eventId}: ${queueErr.message}`);
      }
      throw new Error(`queue record write failed before the action ran; no action executed: ${queueErr.message}`);
    }

    if (retryOf) {
      await _runHooksSafely(config, enrichedEvent, assessment);
    }

    // Pass enrichedEvent so dispatchers receive the full context block.
    let executed;
    try {
      executed = await _executeAction(config, enrichedEvent, assessment, adapter);
    } catch (actionErr) {
      try {
        await completeItem(config, intent.id, { status: 'failed' });
      } catch (queueErr) {
        console.warn(`[pipeline] could not mark intent record ${intent.id} failed for event ${eventId}: ${queueErr.message}`);
      }
      throw actionErr;
    }
    const { actions_taken, queue_reason: deferredQueueReason, dispatch_results } = executed;

    // 'dispatch' and 'escalate' classes always land in the pending queue even
    // when they are in auto_approve. A multi-action verdict (T7, lr-f0f2) may
    // execute one or more classes immediately (actions_taken non-empty) AND
    // still carry a queue_reason from a 'dispatch'/'escalate' class in the
    // same verdict — the item is queued in that case so the deferred portion
    // is tracked, but the already-executed actions are not undone or re-run.
    if (deferredQueueReason !== null) {
      let labelsAppliedAt = null;
      try {
        if (await _applyLabels(config, event, assessment, adapter, 'queued')) {
          labelsAppliedAt = new Date().toISOString();
        }
      } catch (labelErr) {
        console.warn(`[pipeline] label_item failed for event ${eventId}: ${labelErr.message}`);
      }

      // The intent record becomes the pending item; on failure it stays
      // 'executing' and keeps the consumed reply consumed.
      try {
        await completeItem(config, intent.id, {
          status: 'pending',
          queue_reason: deferredQueueReason,
          dispatch_results,
          labels_applied_at: labelsAppliedAt,
        });
      } catch (queueErr) {
        console.warn(`[pipeline] could not complete queue record ${intent.id} for event ${eventId}: ${queueErr.message}`);
      }

      // A dispatcher that returned a task id means the issue is accepted. Applied
      // after the queue record is complete and never throws, so a label failure
      // cannot change the dispatch result or the record.
      await applyAcceptedOnDispatch(config, event, () => adapter, dispatch_results);

      return {
        event_id: eventId,
        status: 'queued',
        assessment,
        action_taken: actions_taken[0] ?? null,
        actions_taken,
        queue_reason: deferredQueueReason,
        dispatch_results: dispatch_results ?? null,
        dispatched_at: null,
        error: null,
      };
    }

    // Successfully dispatched — apply labels unconditionally.
    let labelsAppliedAt = null;
    try {
      if (await _applyLabels(config, event, assessment, adapter, 'dispatched')) {
        labelsAppliedAt = new Date().toISOString();
      }
    } catch (labelErr) {
      console.warn(`[pipeline] label_item failed for event ${eventId}: ${labelErr.message}`);
    }

    // Complete the intent record. An action like an approve posts no comment, so
    // this record (marker and link) is what shows the thread was consumed. On
    // failure it stays 'executing', which runPipeline skips like 'dispatched'.
    try {
      await completeItem(config, intent.id, {
        status: 'dispatched',
        resolved_action: actions_taken.join(','),
        labels_applied_at: labelsAppliedAt,
      });
    } catch (queueErr) {
      console.warn(`[pipeline] could not complete queue record ${intent.id} for event ${eventId}: ${queueErr.message}`);
    }

    return {
      event_id: eventId,
      status: 'dispatched',
      assessment,
      // action_taken is retained for backward compat (first action executed);
      // actions_taken is the full ordered list (T7, lr-f0f2).
      action_taken: actions_taken[0] ?? null,
      actions_taken,
      queue_reason: null,
      dispatch_results: null,
      dispatched_at: new Date().toISOString(),
      error: null,
    };
  } catch (err) {
    // Any unrecoverable error from enrich/assess/dispatch becomes a PipelineError result.
    return {
      event_id: eventId,
      status: 'error',
      assessment: null,
      action_taken: null,
      actions_taken: [],
      queue_reason: null,
      dispatch_results: null,
      dispatched_at: null,
      error: err.message ?? String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Batch pipeline
// ---------------------------------------------------------------------------

/**
 * True when `item` is the newest queue entry for `event`, is a resolved
 * (approved/overridden) needs_changes item, and the polled event was updated
 * after the item was resolved.
 *
 * @param {object|undefined} item
 * @param {object} event
 * @returns {boolean}
 */
function _isReplyCheckableTerminal(item, event) {
  if (!item || !['approved', 'overridden', 'dispatched', 'executing'].includes(item.status)) {
    return false;
  }
  if (!isAwaitingInfoVerdict(item.assessment)) {
    return false;
  }
  const updatedAt = Date.parse(event.metadata?.updated_at ?? '');
  const resolvedAt = Date.parse(item.resolved_at ?? '');
  return Number.isFinite(updatedAt) && Number.isFinite(resolvedAt) && updatedAt > resolvedAt;
}

/** updated_at per answered item at which no person had written; lives as long as the process. */
const _quietAnswered = new Map();

/**
 * The source stamps by the whole second, so a look counts only when updated_at
 * is this far back: later comments cannot carry it any more, also when the two
 * clocks differ a little.
 */
const SETTLED_AFTER_MS = 30_000;

/**
 * True when the comments of an answered issue are worth asking for: it was
 * updated after the answer, and not only as far as already looked at.
 */
function _isAnsweredCheckable(item, event) {
  const updatedAt = event.metadata?.updated_at ?? '';
  return Date.parse(updatedAt) > Date.parse(item.resolved_at ?? '') && _quietAnswered.get(item.id) !== updatedAt;
}

/**
 * Run all events through the full pipeline.
 *
 * Processes each event independently — one bad event never halts the run.
 * Errors are collected in the returned errors array and also appear as
 * PipelineResult entries with status='error' in the appropriate bucket.
 *
 * @param {object}   config
 * @param {object[]} events   - Array of normalized Events from the adapter
 * @param {object}   adapter  - Source adapter
 * @returns {Promise<{ dispatched: object[], queued: object[], errors: object[], assessment_failed: object[] }>}
 */
export async function runPipeline(config, events, adapter) {
  const dispatched = [];
  const queued = [];
  const errors = [];
  const assessmentFailed = [];

  // Build a set of event IDs to skip on this poll cycle. Every decision is made from the
  // NEWEST queue entry for the event only (latestByEvent), so an older entry can never
  // shadow a newer one (e.g. a human rejecting a fresh verdict re-opens the event):
  //   - 'pending': awaiting human review; don't re-assess.
  //   - 'approved': action already executed (or queued for execution); don't re-queue.
  //   - 'dispatched' records (a re-assessment that already executed): always skipped.
  //   - overridden needs_changes items: skipped too. Of the skipped resolved items, only
  //     those whose verdict is awaiting-info (approved, overridden or dispatched) are
  //     reply-checked below, instead of being re-assessed on every poll.
  // A newest entry that is rejected, superseded, or overridden but not needs_changes
  // means the event IS re-assessed — the human explicitly declined, so a re-opened or
  // updated issue should be triaged fresh.
  //
  // lr-910ca2: 'pending' items with queue_reason 'awaiting_info' are skipped like
  // any pending item, but a skip alone was exactly the bug this task fixes (a
  // clarifying-question reply never got looked at again). They are also scanned
  // separately, below, for a qualifying reply — scoped to only awaiting_info
  // items so this does not grow the per-poll adapter.list_comments call volume
  // to the full open-issue set (rate-limit sensitive; see lr-b3a052).
  //
  // lr-fd56bc: a resolved (approved/overridden) item that parked a clarifying
  // question is also skipped here and reply-checked below, only when this
  // poll shows its event updated after it was resolved. latestByEvent keeps the
  // newest queue entry per event so an event that already has a fresh entry
  // (or was re-queued) is never reply-checked against its older, terminal one.
  //
  // A pending 'assessment_failed' item is skipped too, except that the event loop
  // assesses it again, once, when its retry is due and this poll lists its event.
  const dueRetries = new Map();
  const skipEventIds = new Set();
  const awaitingInfoItems = [];
  const latestByEvent = new Map();
  try {
    const existing = await readAll(config);
    for (const item of existing) {
      if (item.event?.id) {
        latestByEvent.set(item.event.id, item);
      }
    }
    for (const item of latestByEvent.values()) {
      // 'answered' waits for a person to write again, which is checked below.
      if (item.status === 'answered') {
        skipEventIds.add(item.event.id);
        continue;
      }
      // 'dispatched' records an execution that completed. 'executing' means only that the
      // intent was recorded before the action; the action may or may not have run (a failed
      // completion write or a crash between the intent write and the action leaves it newest).
      // By design the event stays skipped, so the action is at-most-once and never repeated;
      // an awaiting-info verdict can still be reply-checked.
      // 'failed' is not skipped, so the event is re-assessed like a rejected one.
      const parkedResolved =
        item.status === 'dispatched' || item.status === 'executing'
        || (item.status === 'overridden' && isAwaitingInfoVerdict(item.assessment));
      if (item.status !== 'pending' && item.status !== 'approved' && !parkedResolved) {
        continue;
      }
      if (item.status === 'pending' && item.queue_reason === 'awaiting_info') {
        if (item.event?.id) {
          awaitingInfoItems.push(item);
          // Still pending, so the plain path must not re-assess it even when no reply
          // qualifies this cycle; its event can be re-listed (updated_at bumps).
          skipEventIds.add(item.event.id);
        }
        continue;
      }
      if (item.event?.id) {
        skipEventIds.add(item.event.id);
        if (isRetryDue(item)) {
          dueRetries.set(item.event.id, item);
        }
      }
    }
  } catch {
    // readAll never throws, but guard defensively — dedup is best-effort.
  }

  const record = (result) => {
    if (result.status === 'dispatched') {
      dispatched.push(result);
    } else if (result.status === 'queued') {
      queued.push(result);
    } else if (result.status === 'assessment_failed') {
      assessmentFailed.push(result);
    } else if (result.status === 'error') {
      errors.push(result);
    }
  };

  // Reply-triggered re-assessment (lr-910ca2): re-assessed items resolve
  // their stale entry and re-enter processEvent, which executes or enqueues
  // by router.js's normal rules (src/awaiting_info.js). The event id must not be
  // immediately re-processed by this same cycle's event loop below, so it
  // joins skipEventIds exactly like any other freshly-pending item would.
  // Items with no qualifying reply are left untouched — falling through to
  // src/stale.js's existing idle-close sweep, unchanged.
  if (typeof adapter.list_comments === 'function' && awaitingInfoItems.length > 0) {
    const { reassessed } = await processAwaitingInfoItems(config, adapter, awaitingInfoItems, { processEvent });
    for (const result of reassessed) {
      if (result.result?.status === 'error') {
        // The stale entry is already superseded, so the event is re-assessed fresh on its
        // next updated poll; a failed re-entry is a warning here, as a failed re-assessment
        // always was, not a poll-level error.
        console.warn(`[pipeline] awaiting_info re-assessment failed for item ${result.resolved_id}: ${result.result.error}`);
      } else if (result.result) {
        record(result.result);
      }
      // Skip this event for the rest of THIS cycle's loop regardless of
      // whether the fresh verdict dispatched immediately or re-queued — the
      // reply that triggered re-assessment is the same GitHub activity that
      // bumped the event's updated_at, so it may also appear in `events`
      // below; it must not be processed a second time in the same cycle.
      const resolvedItem = awaitingInfoItems.find((item) => item.id === result.resolved_id);
      if (resolvedItem?.event?.id) {
        skipEventIds.add(resolvedItem.event.id);
      }
    }
  } else {
    // No qualifying-reply check is possible without list_comments (adapter
    // does not implement it) — treat awaiting_info items the same as any
    // other pending item this cycle (skip) rather than silently dropping
    // them from dedup, which would risk a duplicate queue entry.
    for (const item of awaitingInfoItems) {
      if (item.event?.id) {
        skipEventIds.add(item.event.id);
      }
    }
  }

  // Terminal reply-check (lr-fd56bc): only events this poll shows as updated
  // after their resolved needs_changes item was resolved are looked at, so idle
  // items add no API volume. The terminal entry is never mutated; a qualifying
  // reply enqueues a fresh verdict that records the old item id. An answered
  // item (DD-022) is looked at the same way, except that any comment a person
  // wrote after the answer counts.
  if (typeof adapter.list_comments === 'function') {
    for (const event of events) {
      const latest = latestByEvent.get(event.id);
      const answered = latest?.status === 'answered';
      if (answered ? !_isAnsweredCheckable(latest, event) : !_isReplyCheckableTerminal(latest, event)) {
        continue;
      }
      try {
        const lookedAt = Date.now();
        const comments = await adapter.list_comments(config, event);
        const replied = answered
          ? await personWroteSince(config, adapter, comments, latest)
          : qualifyingReplyFrom(comments, latest) !== null;
        if (!replied) {
          if (answered && lookedAt - Date.parse(event.metadata?.updated_at) >= SETTLED_AFTER_MS) {
            _quietAnswered.set(latest.id, event.metadata?.updated_at);
          }
          continue;
        }
        record(await processEvent(config, event, adapter, { comments, reassessedFrom: latest.id }));
      } catch (err) {
        console.warn(`[pipeline] terminal reply-check failed for item ${latest.id}: ${err.message}`);
      }
    }
  }

  // One-time completion of post-acceptance work legacy items missed (src/backfill.js).
  // Runs before the event loop so an accepted item is judged by the entry it has now,
  // not by one this poll is about to append; re-assessments above already count.
  await runBackfill(config, events, adapter, { filterTrustedLabels: _filterTrustedAxisLabels });

  for (const event of events) {
    const retryOf = dueRetries.get(event.id) ?? null;
    if (retryOf === null && skipEventIds.has(event.id)) {
      continue; // already pending or approved; skip re-assessment
    }
    dueRetries.delete(event.id);

    // processEvent never throws — safe to await in a loop.
    record(await processEvent(config, event, adapter, { retryOf }));
  }

  return { dispatched, queued, errors, assessment_failed: assessmentFailed };
}
