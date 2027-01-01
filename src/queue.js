/**
 * Pending queue module for clagentic:triage.
 *
 * Stores items awaiting human review as an append-only JSONL file. The file
 * path comes from config.pending_queue (default: .triage/pending.jsonl).
 *
 * Resolutions rewrite the full file — this is a local CLI tool where queue
 * sizes are small; the simplicity of full-rewrite beats the complexity of
 * random-access updates. A rewrite carries every unparseable or invalid line
 * through byte-for-byte in its original position; only valid records are
 * re-serialised.
 *
 * Locking contract (single host, several processes: the watch service and CLI
 * commands share one queue file):
 *   - Every write (enqueue, resolveItem, completeItem, markItem) runs inside withQueueLock,
 *     so each append and each read-modify-write is serialised across processes.
 *   - The lock is the sibling file `<queue>.lock`, created with an exclusive
 *     open ('wx') and holding the owner pid, an owner token and the acquisition
 *     time. Acquisition retries with bounded backoff until
 *     `queue_lock_timeout_ms`, then throws QueueError 'lock_timeout'.
 *   - A lock whose owner pid is dead, or that is older than
 *     `queue_lock_stale_ms`, is broken with a warning. Breaking is
 *     compare-then-unlink, so a tiny window remains in which two waiters break
 *     the same stale lock; the loser's exclusive create still fails safely.
 *   - The lock is released in `finally` on every path.
 *   - Full rewrites write a temp file in the queue's directory and rename it
 *     over the queue file, so a crash never truncates the queue and a reader
 *     sees the whole old file or the whole new file.
 *   - Readers (readAll, listItems) take no lock.
 */

import { readFile, writeFile, mkdir, open, rename, unlink, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname } from 'path';
import { randomBytes } from 'crypto';
import { resolveVocabulary, isStatusLabel } from './labels.js';
import { ASSESSMENT_FAILED_REASON } from './assessment_retry.js';

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class QueueError extends Error {
  /**
   * @param {string} message  - Human-readable description
   * @param {string} code     - Machine-readable error code
   */
  constructor(message, code) {
    super(message);
    this.name = 'QueueError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Generate a simple time-prefixed ID that requires no external dependency.
 * Format: <base36 timestamp>-<random hex suffix>
 *
 * @returns {string}
 */
function generateId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/**
 * Return the queue file path from config, falling back to the default.
 *
 * @param {object} config
 * @returns {string}
 */
function queuePath(config) {
  return config.pending_queue ?? '.triage/pending.jsonl';
}

/**
 * Validate a deserialized queue record. Returns true if the record is
 * structurally sound; false (with a console.warn) if it is corrupt or missing
 * required fields. A single corrupt record must not prevent the rest of the
 * queue from loading.
 *
 * Required fields:
 *   - id:              non-empty string
 *   - event:           object with a non-empty string `repo` field
 *   - assessment:      object with string `verdict` and number `confidence` (0–1)
 *   - created_at:      string (ISO 8601; format is not re-parsed, only type-checked)
 *
 * Note: queue records written by `enqueue` use `queued_at`, not `created_at`.
 * The validator accepts either field name so that records from both the current
 * writer and any future schema variation pass without false positives.
 *
 * @param {unknown} record
 * @returns {boolean}
 */
function _validate_record(record) {
  if (record === null || typeof record !== 'object') {
    console.warn('[queue] skipping corrupt record: not an object', record);
    return false;
  }

  if (typeof record.id !== 'string' || record.id.length === 0) {
    console.warn('[queue] skipping corrupt record: id is missing or not a non-empty string', record);
    return false;
  }

  if (record.event === null || typeof record.event !== 'object') {
    console.warn(`[queue] skipping corrupt record ${record.id}: event is missing or not an object`);
    return false;
  }

  if (typeof record.event.repo !== 'string' || record.event.repo.length === 0) {
    console.warn(`[queue] skipping record ${record.id}: event.repo is missing or empty`);
    return false;
  }

  if (
    record.assessment === null ||
    typeof record.assessment !== 'object' ||
    typeof record.assessment.verdict !== 'string' ||
    typeof record.assessment.confidence !== 'number' ||
    record.assessment.confidence < 0 ||
    record.assessment.confidence > 1
  ) {
    console.warn(
      `[queue] skipping corrupt record ${record.id}: assessment.verdict or assessment.confidence is missing or invalid`,
    );
    return false;
  }

  // Accept either created_at (external schema) or queued_at (written by enqueue).
  const timestamp = record.created_at ?? record.queued_at;
  if (typeof timestamp !== 'string') {
    console.warn(
      `[queue] skipping corrupt record ${record.id}: created_at/queued_at is missing or not a string`,
    );
    return false;
  }

  return true;
}

/**
 * Read and parse all lines from the JSONL file. Returns an empty array if the
 * file does not exist or is empty. Never throws on missing file. Corrupt lines
 * are skipped with a warning rather than causing the whole load to fail.
 *
 * @param {string} filePath
 * @returns {Promise<object[]>}
 */
async function readLines(filePath) {
  const entries = await readEntries(filePath);
  return entries.filter((e) => e.record !== null).map((e) => e.record);
}

/**
 * Read every non-blank line in file order. A valid line is `{ raw, record }`;
 * a line that is unparseable or fails _validate_record is `{ raw, record: null }`
 * (warned about here). Rewrites carry the raw text of skipped lines through so a
 * corrupt line is never silently deleted.
 *
 * @param {string} filePath
 * @returns {Promise<{raw: string, record: object|null}[]>}
 */
async function readEntries(filePath) {
  if (!existsSync(filePath)) {
    return [];
  }
  const text = await readFile(filePath, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  const entries = [];
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      console.warn('[queue] skipping unparseable JSONL line:', line.slice(0, 120));
      entries.push({ raw: line, record: null });
      continue;
    }
    entries.push({ raw: line, record: _validate_record(parsed) ? parsed : null });
  }
  return entries;
}

/**
 * Write entries back to the JSONL file, one per line, in order: valid records
 * re-serialised, skipped lines as their original raw text.
 * Creates parent directories if they do not exist.
 *
 * @param {string} filePath
 * @param {{raw: string, record: object|null}[]} entries
 * @returns {Promise<void>}
 */
async function writeEntries(filePath, entries) {
  await mkdir(dirname(filePath), { recursive: true });
  const content = entries
    .map((e) => (e.record === null ? e.raw : JSON.stringify(e.record)))
    .join('\n') + (entries.length > 0 ? '\n' : '');
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const DEFAULT_LOCK_STALE_MS = 60000;
const LOCK_BACKOFF_START_MS = 10;
const LOCK_BACKOFF_MAX_MS = 100;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when a process with this pid exists (EPERM means it exists but is not ours). */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function readLockOwner(lockPath) {
  let raw;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return { raw, info: JSON.parse(raw) };
  } catch {
    // An owner between open and write leaves an empty file; age decides then.
    return { raw, info: null };
  }
}

/**
 * Break the lock when its owner is dead or it is older than staleMs. Returns
 * true when the lock is gone (broken or already released) so the caller retries.
 */
async function breakIfStale(lockPath, staleMs) {
  const owner = await readLockOwner(lockPath);
  if (owner === null) return true;

  let acquiredAt = owner.info ? Date.parse(owner.info.acquired_at) : NaN;
  if (Number.isNaN(acquiredAt)) {
    try {
      acquiredAt = (await stat(lockPath)).mtimeMs;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      throw err;
    }
  }
  const dead = owner.info !== null && !pidAlive(owner.info.pid);
  const old = Date.now() - acquiredAt > staleMs;
  if (!dead && !old) return false;

  // Only unlink the lock we judged stale, not one acquired since.
  const again = await readLockOwner(lockPath);
  if (again === null) return true;
  if (again.raw !== owner.raw) return false;

  const reason = dead ? `owner pid ${owner.info.pid} is not running` : `older than ${staleMs}ms`;
  console.warn(`[queue] breaking stale lock ${lockPath}: ${reason}`);
  await unlink(lockPath).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  return true;
}

/**
 * Run fn while holding the queue's cross-process write lock (see the module
 * header for the contract). Resolves to fn's result; fn's error propagates and
 * the lock is released either way.
 *
 * @template T
 * @param {string} filePath - queue file path
 * @param {() => Promise<T>} fn
 * @param {object} [config] - reads queue_lock_timeout_ms and queue_lock_stale_ms
 * @returns {Promise<T>}
 */
async function withQueueLock(filePath, fn, config = {}) {
  const timeoutMs = config.queue_lock_timeout_ms ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = config.queue_lock_stale_ms ?? DEFAULT_LOCK_STALE_MS;
  const lockPath = `${filePath}.lock`;
  const token = randomBytes(8).toString('hex');

  await mkdir(dirname(filePath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let delay = LOCK_BACKOFF_START_MS;
  for (;;) {
    let handle;
    try {
      handle = await open(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (await breakIfStale(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new QueueError(`Timed out after ${timeoutMs}ms waiting for queue lock ${lockPath}`, 'lock_timeout');
      }
      await sleep(delay + Math.floor(Math.random() * delay));
      delay = Math.min(delay * 2, LOCK_BACKOFF_MAX_MS);
      continue;
    }
    try {
      // Stamped here, once the exclusive create has succeeded: a stamp taken
      // before the wait loop would make a lock won after a long wait look aged.
      const payload = JSON.stringify({ pid: process.pid, token, acquired_at: new Date().toISOString() });
      await handle.writeFile(payload, 'utf8');
    } catch (err) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw err;
    }
    await handle.close();
    break;
  }

  try {
    return await fn();
  } finally {
    // Release only a lock that is still ours; a stale-break by another process
    // may have replaced it.
    const owner = await readLockOwner(lockPath).catch(() => null);
    if (owner?.info?.token === token) {
      await unlink(lockPath).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Append one item to the queue. Creates the file and parent directories if
 * they do not already exist.
 *
 * @param {object} config
 * @param {object} opts
 * @param {object} opts.event              - EnrichedEvent
 * @param {object} opts.assessment         - Assessment
 * @param {string} opts.queue_reason       - 'awaiting_approval' | 'awaiting_info' | 'low_confidence' | 'dispatch' | 'escalate' | 'assessment_failed'
 * @param {{attempts: number, next_at: string|null}|null} [opts.retry] - Retry record of an
 *   'assessment_failed' item. Omitted from the record when null.
 * @param {Array|null} [opts.dispatch_results] - Per-dispatcher outcomes for 'dispatch'-class items
 * @param {string|null} [opts.reassessed_from] - Id of the earlier item this verdict re-assesses
 *   (a terminal item is never mutated; the link lives on the fresh item). Omitted from the record when null.
 * @param {{id: number|null, created_at: string|null}|null} [opts.consumed_comment] - Last comment the
 *   assessment saw; a reply must be newer to qualify again. Omitted from the record when null.
 * @param {string|null} [opts.resolved_status] - Append the record already resolved with this status
 *   (e.g. 'executing': the intent recorded before an immediate action; the action may or
 *   may not have run, and completeItem completes the record afterwards). Null (default) appends 'pending'.
 * @param {string|null} [opts.resolved_action] - Action classes executed, for a resolved record.
 * @param {string|null} [opts.labels_applied_at] - ISO time the assessed labels were applied at
 *   enqueue. Omitted from the record when null.
 * @returns {Promise<object>} The new queue item with id and queued_at filled in.
 */
export async function enqueue(config, {
  event, assessment, queue_reason, dispatch_results = null, reassessed_from = null, consumed_comment = null,
  resolved_status = null, resolved_action = null, labels_applied_at = null, retry = null,
}) {
  const filePath = queuePath(config);
  const item = _newItem({
    event, assessment, queue_reason, dispatch_results, reassessed_from, consumed_comment,
    resolved_status, resolved_action, labels_applied_at, retry,
  });

  // Append a single JSON line to the file.
  const line = JSON.stringify(item) + '\n';
  await withQueueLock(filePath, () => writeFile(filePath, line, { flag: 'a', encoding: 'utf8' }), config);

  return item;
}

/** A new record, as enqueue describes it. */
function _newItem({
  event, assessment, queue_reason, dispatch_results = null, reassessed_from = null, consumed_comment = null,
  resolved_status = null, resolved_action = null, labels_applied_at = null, retry = null,
}) {
  const now = new Date().toISOString();

  return {
    id: generateId(),
    queued_at: now,
    queue_reason,
    event,
    assessment,
    status: resolved_status ?? 'pending',
    resolved_at: resolved_status ? now : null,
    resolved_action: resolved_status ? resolved_action : null,
    dispatch_results,
    ...(reassessed_from ? { reassessed_from } : {}),
    ...(consumed_comment ? { consumed_comment } : {}),
    ...(labels_applied_at ? { labels_applied_at } : {}),
    ...(retry ? { retry } : {}),
  };
}

/** The queue_reason of an issue a stable release left open (DD-022). */
export const LEFT_OPEN_REASON = 'left_open_at_release';

/** Stands where an assessment goes on a record no model call made. */
function _noAssessment() {
  return {
    verdict: 'none',
    confidence: 0,
    reasoning: '',
    suggested_action: { classes: [], body: null, dispatch_target: null, labels: [] },
    not_assessed: true,
  };
}

/**
 * The time to record as the moment a thread was read, taken just before the read:
 * just under the whole second, as the source stamps comments by the second.
 */
export function threadReadTime() {
  return new Date(Math.floor(Date.now() / 1000) * 1000 - 1).toISOString();
}

/**
 * Record that an issue was answered (DD-022). Every pending entry of the issue
 * becomes 'answered'. With none pending, or when the newest entry is still not an
 * answered one, an 'answered' record is added, so the poll always judges the issue
 * by an answered entry. Repeating the call for the same comment writes nothing.
 * With `queued_before` only the pending entries queued up to then are answered,
 * no record is added, and with none of them the file is not written.
 *
 * @param {object} config
 * @param {object} opts
 * @param {object} opts.event - the issue as a normalized Event
 * @param {string} opts.comment_url - address of the comment that answers
 * @param {string} opts.read_at - ISO time just before the thread was read; becomes
 *   resolved_at, so nothing the read did not hold counts as seen
 * @param {{id: number|null, created_at: string|null}|null} [opts.consumed_comment] - last
 *   comment in the thread before the answer
 * @param {string} [opts.resolved_action]
 * @param {string} [opts.queued_before] - ISO time of the answer; an unreadable one takes no entry
 * @param {boolean} [opts.dry_run] - with queued_before: write nothing
 * @returns {Promise<string[]>} ids of the entries that were answered, or with dry_run would be
 */
export async function answerIssue(config, {
  event, comment_url, read_at, consumed_comment = null, resolved_action = 'respond', queued_before, dry_run = false,
}) {
  const filePath = queuePath(config);
  const limited = queued_before !== undefined;
  const waits = (record) => record?.event.id === event.id && record.status === 'pending'
    && (!limited || Date.parse(record.queued_at ?? record.created_at) <= Date.parse(queued_before));
  if (limited) {
    // Looked at without the lock first: an issue with nothing waiting costs no write.
    const waiting = (await readAll(config)).filter(waits).map((record) => record.id);
    if (dry_run || waiting.length === 0) {
      return waiting;
    }
  }
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);
    const ofIssue = entries.filter((e) => e.record?.event.id === event.id);
    const pending = ofIssue.filter((e) => waits(e.record));
    const newest = ofIssue.at(-1)?.record;

    const recorded = newest?.status === 'answered' && newest.comment_url === comment_url;
    if (pending.length === 0 && (limited || recorded)) {
      return [];
    }

    const answer = (record) => {
      const { consumed_comment: _assessed, ...rest } = record;
      return {
        ...rest,
        status: 'answered',
        resolved_at: read_at,
        resolved_action,
        comment_url,
        ...(consumed_comment ? { consumed_comment } : {}),
      };
    };
    for (const entry of pending) {
      entry.record = answer(entry.record);
    }
    if (!limited && (pending.length === 0 || ofIssue.at(-1).record.status !== 'answered')) {
      const assessment = newest?.assessment ?? _noAssessment();
      entries.push({ raw: '', record: answer(_newItem({ event, assessment, queue_reason: 'answered' })) });
    }
    await writeEntries(filePath, entries);

    return pending.map((e) => e.record.id);
  }, config);
}

/**
 * Add the pending entry of an issue a stable release left open, unless the issue
 * has a pending entry already or one for this release exists.
 *
 * @param {object} config
 * @param {object} opts
 * @param {object} opts.event - the issue as a normalized Event
 * @param {string} opts.release_tag
 * @returns {Promise<object|null>} the new item, or null when none was needed
 */
export async function addLeftOpenItem(config, { event, release_tag }) {
  const filePath = queuePath(config);
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);
    const known = entries.some((e) => e.record?.event.id === event.id
      && (e.record.status === 'pending' || e.record.release_tag === release_tag));
    if (known) {
      return null;
    }
    const item = {
      ..._newItem({ event, assessment: _noAssessment(), queue_reason: LEFT_OPEN_REASON }),
      release_tag,
    };
    entries.push({ raw: '', record: item });
    await writeEntries(filePath, entries);
    return item;
  }, config);
}

/**
 * Read all queue items. Returns an array ordered oldest-first (most recent last).
 * Never throws — returns [] if the file is missing or empty.
 *
 * @param {object} config
 * @returns {Promise<object[]>}
 */
export async function readAll(config) {
  return readLines(queuePath(config));
}

/**
 * List queue items filtered by one or more status values.
 *
 * @param {object}   config
 * @param {object}   [opts]
 * @param {string[]} [opts.status=['pending']]  - Array of status strings to include
 * @returns {Promise<object[]>}
 */
export async function listItems(config, { status = ['pending'] } = {}) {
  const all = await readLines(queuePath(config));
  return all.filter((item) => status.includes(item.status));
}

/**
 * Resolve a pending queue item by marking it approved, rejected, or overridden.
 *
 * @param {object} config
 * @param {string} id     - ID of the item to resolve
 * @param {object} opts
 * @param {string} opts.action                   - 'approved' | 'rejected' | 'overridden'
 * @param {string|null} [opts.resolved_action_class] - Used when action='overridden'; names the action class to execute
 * @param {Array|null} [opts.dispatch_results]   - Per-dispatcher outcomes when action class is 'dispatch'
 * @returns {Promise<object>} The updated item.
 * @throws {QueueError} with code 'not_found' when the id is not in the queue.
 * @throws {QueueError} with code 'already_resolved' when the item is not in 'pending' status.
 */
export async function resolveItem(config, id, { action, resolved_action_class = null, dispatch_results = null }) {
  const filePath = queuePath(config);
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);

    const index = entries.findIndex((e) => e.record !== null && e.record.id === id);
    if (index === -1) {
      throw new QueueError(`Queue item not found: ${id}`, 'not_found');
    }

    const item = entries[index].record;
    if (item.status !== 'pending') {
      throw new QueueError(
        `Queue item ${id} is already resolved (status: ${item.status})`,
        'already_resolved',
      );
    }

    const updated = {
      ...item,
      status: action,
      resolved_at: new Date().toISOString(),
      resolved_action: resolved_action_class,
      dispatch_results,
    };

    entries[index] = { raw: '', record: updated };
    await writeEntries(filePath, entries);

    return updated;
  }, config);
}

/**
 * Statuses an 'executing' intent record may be completed to. 'executing' itself
 * means the intent was recorded before the action; the action may or may not
 * have run, and a record left 'executing' keeps the event skipped (at-most-once).
 */
const COMPLETION_STATUSES = ['dispatched', 'pending', 'failed'];

/**
 * Complete an 'executing' intent record (written by enqueue with
 * resolved_status 'executing' before an immediate action ran) once the action
 * has finished. The same record is rewritten in place, under the queue lock, so
 * one execution leaves one record and the intent never has to be undone.
 *
 * - 'dispatched': the action ran; resolved_action names the classes executed.
 * - 'pending': a dispatch/escalate class deferred to human review; the record
 *   becomes the pending item (queue_reason and dispatch_results set, resolved_at cleared).
 * - 'failed': the action threw; the record is terminal and the event is re-assessed on a later poll.
 *
 * @param {object} config
 * @param {string} id
 * @param {object} opts
 * @param {'dispatched'|'pending'|'failed'} opts.status
 * @param {string|null} [opts.resolved_action] - Action classes executed, for 'dispatched'
 * @param {string|null} [opts.queue_reason] - Required for 'pending'
 * @param {Array|null} [opts.dispatch_results]
 * @param {string|null} [opts.labels_applied_at] - Set only when non-null
 * @returns {Promise<object>} The updated item.
 * @throws {QueueError} 'invalid_status' for a status outside the completion set,
 *   'not_found' for an unknown id, 'not_executing' when the record is not in 'executing'.
 */
export async function completeItem(config, id, {
  status, resolved_action = null, queue_reason = null, dispatch_results = null, labels_applied_at = null,
}) {
  if (!COMPLETION_STATUSES.includes(status)) {
    throw new QueueError(`completeItem cannot complete to status: ${status}`, 'invalid_status');
  }

  const filePath = queuePath(config);
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);

    const index = entries.findIndex((e) => e.record !== null && e.record.id === id);
    if (index === -1) {
      throw new QueueError(`Queue item not found: ${id}`, 'not_found');
    }

    const item = entries[index].record;
    if (item.status !== 'executing') {
      throw new QueueError(`Queue item ${id} is not executing (status: ${item.status})`, 'not_executing');
    }

    const pending = status === 'pending';
    const updated = {
      ...item,
      status,
      queue_reason: pending ? queue_reason : item.queue_reason,
      resolved_at: pending ? null : new Date().toISOString(),
      resolved_action: status === 'dispatched' ? resolved_action : null,
      dispatch_results,
      ...(labels_applied_at ? { labels_applied_at } : {}),
    };

    entries[index] = { raw: '', record: updated };
    await writeEntries(filePath, entries);

    return updated;
  }, config);
}

/**
 * Rewrite a pending 'assessment_failed' item with the outcome of a retry, under
 * the queue lock: same record, same id, same place in the file. The retry record
 * is dropped unless one is passed. With resolved_status 'executing' it becomes
 * the intent record that completeItem later completes.
 *
 * @param {object} config
 * @param {string} id
 * @param {object} opts - as for enqueue
 * @returns {Promise<object>} The updated item.
 * @throws {QueueError} 'not_found' for an unknown id, 'already_resolved' when the
 *   item is no longer pending with queue_reason 'assessment_failed'.
 */
export async function rewriteFailedItem(config, id, {
  event, assessment, queue_reason, consumed_comment = null, resolved_status = null,
  resolved_action = null, labels_applied_at = null, retry = null,
}) {
  const filePath = queuePath(config);
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);

    const index = entries.findIndex((e) => e.record !== null && e.record.id === id);
    if (index === -1) {
      throw new QueueError(`Queue item not found: ${id}`, 'not_found');
    }

    const { retry: _previous, ...item } = entries[index].record;
    if (item.status !== 'pending' || item.queue_reason !== ASSESSMENT_FAILED_REASON) {
      throw new QueueError(
        `Queue item ${id} no longer waits for a retry (status: ${item.status})`,
        'already_resolved',
      );
    }

    const updated = {
      ...item,
      event,
      assessment,
      queue_reason,
      status: resolved_status ?? 'pending',
      resolved_at: resolved_status ? new Date().toISOString() : null,
      resolved_action: resolved_status ? resolved_action : null,
      ...(consumed_comment ? { consumed_comment } : {}),
      ...(labels_applied_at ? { labels_applied_at } : {}),
      ...(retry ? { retry } : {}),
    };

    entries[index] = { raw: '', record: updated };
    await writeEntries(filePath, entries);

    return updated;
  }, config);
}

/** Bookkeeping fields markItem may set; nothing else on a record is writable through it. */
export const MARKER_FIELDS = ['labels_applied_at', 'acknowledged_at'];

/**
 * Record a bookkeeping marker on an existing item, in any status. Uses the same
 * full-rewrite path as resolveItem but never changes status, resolved_at,
 * resolved_action, assessment, event or dispatch_results.
 *
 * @param {object} config
 * @param {string} id
 * @param {object} fields - subset of MARKER_FIELDS, each an ISO timestamp string
 * @returns {Promise<object>} The updated item.
 * @throws {QueueError} 'invalid_field' for a field outside MARKER_FIELDS, 'not_found' for an unknown id.
 */
export async function markItem(config, id, fields) {
  for (const key of Object.keys(fields)) {
    if (!MARKER_FIELDS.includes(key)) {
      throw new QueueError(`markItem cannot set field: ${key}`, 'invalid_field');
    }
  }

  const filePath = queuePath(config);
  return withQueueLock(filePath, async () => {
    const entries = await readEntries(filePath);

    const index = entries.findIndex((e) => e.record !== null && e.record.id === id);
    if (index === -1) {
      throw new QueueError(`Queue item not found: ${id}`, 'not_found');
    }

    const updated = { ...entries[index].record, ...fields };
    entries[index] = { raw: '', record: updated };
    await writeEntries(filePath, entries);

    return updated;
  }, config);
}

// ---------------------------------------------------------------------------
// Per-issue lifecycle state (T7, lr-f0f2)
// ---------------------------------------------------------------------------

/**
 * Derive an item's current lifecycle state from its live label set.
 *
 * Per this task's spec: prefer deriving state from live GitHub labels over a
 * parallel local store. A parallel store (e.g. a JSON side-index keyed by
 * repo#number) would drift the moment a human relabels an issue directly on
 * GitHub, in a GitHub Action, or via any path other than triage itself —
 * exactly the failure mode a "single source of truth" state machine exists to
 * avoid. The adapter's get_item_labels (T2, lr-a192) already fetches fresh
 * labels for the single-status invariant helper in src/labels.js; this
 * function reuses that same call and the same vocabulary resolution rather
 * than introducing a second labels-reading path.
 *
 * Returns `status: null` (not an error) when the item carries no status/*
 * label — an untouched or newly-opened issue has no lifecycle state yet,
 * which is a valid, expected condition, not a fault.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (must implement get_item_labels)
 * @param {object} event   - Normalized Event (or the { repo, number } subset)
 * @returns {Promise<{ status: string|null, labels: string[] }>}
 *   status is the bare status/* value (e.g. "in-progress"), without the
 *   namespace prefix; labels is the item's full current label set.
 */
export async function getLifecycleState(config, adapter, event) {
  const labels = await adapter.get_item_labels(config, event);
  const vocabulary = resolveVocabulary(config);

  const statusLabel = labels.find((label) => isStatusLabel(label, vocabulary));
  const status = statusLabel ? statusLabel.slice(vocabulary.status_namespace.length + 1) : null;

  return { status, labels };
}
