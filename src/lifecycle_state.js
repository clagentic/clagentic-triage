/**
 * The record of what the lifecycle sweep has already done, per repo, kept
 * across restarts (DD-019).
 *
 *   since    - merged PRs from before this time are never looked at again
 *   baseline - releases published before this time count as done when first
 *              seen; fixed at the repo's first run
 *   done     - merged PR number -> merged_at; release key -> published_at. A
 *              release is done when its key is there, whatever the value
 *   retry    - item key -> { attempts, next_at, at }; `at` is a merged PR's
 *              merged_at, which `since` must not move past
 *
 * Written by temp file and rename, as src/queue.js does. Reasons about keys
 * and timestamps only; it knows nothing of any source adapter.
 */

import { readFile, writeFile, mkdir, rename, unlink } from 'fs/promises';
import { dirname } from 'path';
import { randomBytes } from 'node:crypto';

/** How far back the first run for a repo looks. */
const FIRST_RUN_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** `since` trails the newest finished merge by this, to cover list lag. */
const SINCE_OVERLAP_MS = 24 * 60 * 60 * 1000;

const RETRY_BASE_MS = 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;

const RECORD_VERSION = 1;
const RELEASE_KEY_PREFIX = 'release-';
const OPEN_KEY_PREFIX = 'open-';

/**
 * Key of an item within its repo's `done` map.
 *
 * @param {object} event - Normalized Event, type 'pr' or 'release'
 * @returns {string}
 */
export function itemKey(event) {
  return event.type === 'release' ? event.id.slice(event.id.indexOf('#') + 1) : String(event.number);
}

/** Key of an open PR within its repo's `retry` map. */
export function openItemKey(event) {
  return `${OPEN_KEY_PREFIX}${event.number}`;
}

function _isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const _isTime = (value) => !Number.isNaN(Date.parse(value));

function _isRetryEntry(entry) {
  return (
    _isObject(entry) &&
    typeof entry.attempts === 'number' &&
    _isTime(entry.next_at) &&
    (entry.at === undefined || _isTime(entry.at))
  );
}

function _parseRepos(text) {
  const parsed = JSON.parse(text);
  if (parsed?.version !== RECORD_VERSION || !_isObject(parsed.repos)) {
    throw new Error('not a lifecycle record');
  }
  for (const [repo, rec] of Object.entries(parsed.repos)) {
    const ok =
      _isObject(rec) &&
      !Number.isNaN(Date.parse(rec.since)) &&
      !Number.isNaN(Date.parse(rec.baseline)) &&
      _isObject(rec.done) &&
      Object.values(rec.done).every((value) => typeof value === 'string') &&
      _isObject(rec.retry) &&
      Object.values(rec.retry).every(_isRetryEntry);
    if (!ok) {
      throw new Error(`malformed entry for repo ${repo}`);
    }
  }
  return parsed.repos;
}

/**
 * Load the record. A missing file is an empty record. A malformed one is moved
 * to another name, reported, and also read as empty. One that cannot be read,
 * or cannot be moved, is left alone and nothing is written over it.
 *
 * @param {string|null} [filePath] - falsy keeps the record in memory only
 * @returns {Promise<{ path: string|null, repos: object, written: string|null }>}
 */
export async function loadRecord(filePath) {
  const store = { path: filePath || null, repos: {}, written: null };
  if (!store.path) {
    return store;
  }
  let text;
  try {
    text = await readFile(store.path, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(
        `[lifecycle] ERROR: state file ${store.path} could not be read (${err.message}); ` +
        'leaving it, keeping the record in memory only',
      );
      store.path = null;
    }
    return store;
  }
  try {
    store.repos = _parseRepos(text);
  } catch (err) {
    const kept = `${store.path}.corrupt-${Date.now()}`;
    try {
      await rename(store.path, kept);
      console.error(
        `[lifecycle] ERROR: state file ${store.path} is unusable (${err.message}); ` +
        `kept as ${kept}, starting as a first run`,
      );
    } catch (renameErr) {
      console.error(
        `[lifecycle] ERROR: state file ${store.path} is unusable (${err.message}) and could not be ` +
        `moved aside (${renameErr.message}); leaving it, keeping the record in memory only`,
      );
      store.path = null;
    }
  }
  return store;
}

/**
 * Write the record if it changed. A failure is reported and does not throw: the
 * in-memory record still stands, and the next call tries again.
 *
 * @param {Awaited<ReturnType<typeof loadRecord>>} store
 */
export async function saveRecord(store) {
  if (!store.path) {
    return;
  }
  const text = JSON.stringify({ version: RECORD_VERSION, repos: store.repos }) + '\n';
  if (text === store.written) {
    return;
  }
  const tmpPath = `${store.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await mkdir(dirname(store.path), { recursive: true });
    await writeFile(tmpPath, text, 'utf8');
    await rename(tmpPath, store.path);
    store.written = text;
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    console.error(`[lifecycle] ERROR: state file ${store.path} could not be written: ${err.message}`);
  }
}

/**
 * Return a repo's record, starting one when the repo is new.
 *
 * @returns {{ rec: object, created: boolean }}
 */
export function ensureRepo(store, repo, now) {
  if (Object.hasOwn(store.repos, repo)) {
    return { rec: store.repos[repo], created: false };
  }
  const since = new Date(now - FIRST_RUN_LOOKBACK_MS).toISOString();
  store.repos[repo] = { since, baseline: since, done: {}, retry: {} };
  return { rec: store.repos[repo], created: true };
}

export function markDone(rec, key, value) {
  rec.done[key] = value;
  delete rec.retry[key];
}

/**
 * Put a failed item into retry with a wait of 1 minute, doubling to 60.
 *
 * @returns {number} the wait in ms
 */
export function markFailed(rec, key, at, now) {
  const attempts = (rec.retry[key]?.attempts ?? 0) + 1;
  const waitMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
  rec.retry[key] = { attempts, next_at: new Date(now + waitMs).toISOString(), ...(at ? { at } : {}) };
  return waitMs;
}

export function isWaiting(rec, key, now) {
  return Date.parse(rec.retry[key]?.next_at) > now;
}

/** Forget the waits of open PRs that are no longer listed. */
export function pruneOpenRetries(rec, listedKeys) {
  for (const key of Object.keys(rec.retry)) {
    if (key.startsWith(OPEN_KEY_PREFIX) && !listedKeys.has(key)) {
      delete rec.retry[key];
    }
  }
}

/**
 * Move `since` up to 24 hours before the newest finished merge, but never past
 * an unfinished merged PR, and drop the done entries that fall behind it.
 *
 * Call it only when the repo's merged PRs were listed in this cycle: after a
 * failed listing an unfinished PR could be unknown here.
 *
 * @param {object} rec
 * @param {object[]} listed - the repo's merged PR Events listed this cycle
 */
export function advanceSince(rec, listed) {
  const merged = Object.entries(rec.done).filter(([key]) => !key.startsWith(RELEASE_KEY_PREFIX));
  const finished = merged.map(([, at]) => Date.parse(at)).filter((ms) => !Number.isNaN(ms));
  if (finished.length === 0) {
    return;
  }

  const unfinished = [
    ...listed.filter((event) => !Object.hasOwn(rec.done, itemKey(event))).map((e) => e.metadata?.merged_at),
    ...Object.values(rec.retry).map((entry) => entry.at),
  ]
    .map((at) => Date.parse(at))
    .filter((ms) => !Number.isNaN(ms));

  const target = [Math.max(...finished) - SINCE_OVERLAP_MS, ...unfinished].reduce((a, b) => Math.min(a, b));
  if (target <= Date.parse(rec.since)) {
    return;
  }
  rec.since = new Date(target).toISOString();
  for (const [key, at] of merged) {
    if (Date.parse(at) < target) {
      delete rec.done[key];
    }
  }
}
