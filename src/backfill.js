/**
 * One-time post-acceptance backfill (runPipeline calls it once per poll).
 *
 * Legacy accepted items can be missing work that every current path now does:
 * the assessed axis labels, and the acknowledgment comment on an issue that was
 * dispatched without `respond`. Each half is guarded by a marker on the queue
 * item (labels_applied_at, acknowledged_at), so it runs at most once per item
 * and never re-applies a label a maintainer later removed.
 *
 * Candidates come from the newest queue entry per event only, restricted to a
 * resolved accept item whose event is in this poll's open events. status/*
 * labels are never touched: lifecycle status belongs to src/lifecycle.js.
 *
 * Every failure warns and leaves its marker unset, so the next poll retries;
 * one failing item never stops the others.
 */

import { readAll, markItem } from './queue.js';
import { resolveVocabulary, isStatusLabel } from './labels.js';
import { hasBotComment } from './awaiting_info.js';

const RESOLVED_STATUSES = ['approved', 'overridden', 'dispatched'];

/**
 * Action classes an item actually executed. An approved item ran every class of
 * its assessment; an overridden or auto-dispatched item recorded what ran in
 * resolved_action (comma-joined for a multi-class dispatch).
 *
 * @param {object} item
 * @returns {string[]}
 */
function executedClasses(item) {
  if (item.status === 'approved') {
    const action = item.assessment?.suggested_action ?? {};
    if (Array.isArray(action.classes)) {
      return action.classes;
    }
    return typeof action.class === 'string' ? [action.class] : [];
  }
  return String(item.resolved_action ?? '').split(',').map((c) => c.trim()).filter(Boolean);
}

function _tag(item) {
  return `${item.event.repo}#${item.event.number} item ${item.id}`;
}

async function _backfillLabels(config, item, event, adapter, filterTrustedLabels) {
  const assessed = item.assessment?.suggested_action?.labels;
  if (item.labels_applied_at || !Array.isArray(assessed) || assessed.length === 0) {
    return;
  }
  if (typeof adapter.get_item_labels !== 'function' || typeof adapter.label_item !== 'function') {
    return;
  }

  const vocabulary = resolveVocabulary(config);
  const axisLabels = filterTrustedLabels(config, assessed.filter((label) => !isStatusLabel(label, vocabulary)));
  const live = await adapter.get_item_labels(config, event);
  const missing = axisLabels.filter((label) => !live.includes(label));

  if (missing.length > 0) {
    await adapter.label_item(config, event, missing);
  }
  await markItem(config, item.id, { labels_applied_at: new Date().toISOString() });
  console.log(
    missing.length > 0
      ? `[backfill] ${_tag(item)}: labels added: ${missing.join(', ')}`
      : `[backfill] ${_tag(item)}: labels skipped: nothing missing from the live item`,
  );
}

async function _backfillAcknowledgment(config, item, event, adapter) {
  if (item.acknowledged_at || event.type !== 'issue') {
    return;
  }
  const classes = executedClasses(item);
  if (!classes.includes('dispatch') || classes.includes('respond')) {
    return;
  }
  const body = config.acknowledgment_body;
  if (typeof body !== 'string' || body.trim() === '') {
    return; // an empty acknowledgment_body disables this half
  }
  if (typeof adapter.list_comments !== 'function' || typeof adapter.post_comment !== 'function') {
    return;
  }

  const comments = await adapter.list_comments(config, event);
  if (hasBotComment(comments)) {
    await markItem(config, item.id, { acknowledged_at: new Date().toISOString() });
    console.log(`[backfill] ${_tag(item)}: acknowledgment skipped: the thread already has a bot comment`);
    return;
  }

  await adapter.post_comment(config, event, body);
  await markItem(config, item.id, { acknowledged_at: new Date().toISOString() });
  console.log(`[backfill] ${_tag(item)}: acknowledgment posted`);
}

/**
 * Run the backfill over this poll's open events.
 *
 * @param {object}   config
 * @param {object[]} events  - this poll's open events
 * @param {object}   adapter
 * @param {object}   deps
 * @param {(config: object, labels: string[]) => string[]} deps.filterTrustedLabels
 *   the pipeline's trusted-axis filter (passed in so this module does not import the pipeline)
 * @returns {Promise<void>} never throws
 */
export async function runBackfill(config, events, adapter, { filterTrustedLabels }) {
  let latestByEvent;
  try {
    // Re-read: entries written earlier in this poll (re-assessments) are the newest now.
    latestByEvent = new Map();
    for (const item of await readAll(config)) {
      if (item.event?.id) {
        latestByEvent.set(item.event.id, item);
      }
    }
  } catch (err) {
    console.warn(`[backfill] could not read the queue: ${err.message}`);
    return;
  }

  for (const event of events) {
    const item = latestByEvent.get(event.id);
    if (!item || !RESOLVED_STATUSES.includes(item.status) || item.assessment?.verdict !== 'accept') {
      continue;
    }

    try {
      await _backfillLabels(config, item, event, adapter, filterTrustedLabels);
    } catch (err) {
      console.warn(`[backfill] ${_tag(item)}: labels failed, will retry next poll: ${err.message}`);
    }
    try {
      await _backfillAcknowledgment(config, item, event, adapter);
    } catch (err) {
      console.warn(`[backfill] ${_tag(item)}: acknowledgment failed, will retry next poll: ${err.message}`);
    }
  }
}
