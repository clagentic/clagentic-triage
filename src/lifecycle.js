/**
 * Issue-lifecycle transitions driven by PR-merge, release/tag, and PR-open/
 * ready-for-review events (T6 lr-d557, T10 lr-9e35).
 *
 * These transitions are deterministic label/close operations, not LLM assessments —
 * a merged PR, a published release, an opened PR, or a PR leaving draft state are
 * all facts, not something to triage. This module therefore never imports
 * enrich/assess (src/enricher.js, src/assessor.js); callers (src/cli.js) branch on
 * `event.type` before the pipeline so these events never reach the LLM-assessment
 * path (docs/ADAPTERS.md, DD-013 for the analogous release_notify.js precedent).
 *
 * Four transitions, kept in one module because they share the same closing-issue
 * resolution and single-status-invariant machinery, and because the #1 rule for
 * released tools is that the release pair must never be conflated:
 *
 *   applyMergeTransition       — PR merged to the repo's default branch
 *                                 -> status/awaiting-release on each linked issue.
 *   applyReleaseTransition     — release published -> each issue its merged PRs
 *                                 close is told: in-beta at a prerelease;
 *                                 released and closed at a stable one (DD-021).
 *   applyPrOpenedTransition    — PR opened, linking one or more issues
 *                                 -> status/in-progress on each linked issue.
 *   applyPrReadyForReviewTransition — draft PR marked ready for review
 *                                 -> status/in-review on each linked issue.
 *
 * awaiting-release != released: a merge-close must NOT masquerade as shipped. Only a
 * published stable release may apply the terminal `released` label; merge only ever
 * applies `awaiting-release`. See docs/DESIGN-DECISIONS.md (this task's DD entry).
 */

import { applyStatus } from './status_transition.js';
import { applyReleaseNotice } from './release_notify.js';
import { addLeftOpenItem } from './queue.js';
import {
  loadRecord,
  saveRecord,
  ensureRepo,
  itemKey,
  openItemKey,
  markDone,
  markFailed,
  isWaiting,
  pruneOpenRetries,
  advanceSince,
} from './lifecycle_state.js';

/**
 * Fallback backoff duration (ms) applied when a rate-limited error carries no
 * parseable reset/retry hint. Matches GitHub's documented ~1hr GraphQL point
 * budget window (lr-b3a052) — safer to wait a full window than to guess low
 * and re-trigger the storm this backoff exists to prevent.
 */
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;

/** The status/* value applied when a PR merges to the default branch. */
const AWAITING_RELEASE_STATUS_VALUE = 'awaiting-release';

/** The status/* value applied when a PR opens, linking an issue (T10, lr-9e35). */
const IN_PROGRESS_STATUS_VALUE = 'in-progress';

/** The status/* value applied when a linked PR leaves draft state (T10, lr-9e35). */
const IN_REVIEW_STATUS_VALUE = 'in-review';

/** Failures of one issue that no later attempt can get past. */
const PERMANENT_ISSUE_ERRORS = new Set(['gone', 'locked']);


// ---------------------------------------------------------------------------
// Merge transition
// ---------------------------------------------------------------------------

/**
 * Return true if a normalized PR Event represents a merge to the repo's default
 * branch. Both ingress paths populate the fields this checks:
 *   - webhook: `normalize_webhook` carries `payload.repository.default_branch`
 *     into `metadata.default_branch`.
 *   - poll: `list_merged_prs` resolves it via `get_default_branch` per repo.
 *
 * @param {object} event - Normalized Event (type='pr')
 * @returns {boolean}
 */
export function isMergedToDefaultBranch(event) {
  if (event?.type !== 'pr') {
    return false;
  }
  const meta = event.metadata ?? {};
  if (!meta.merged) {
    return false;
  }
  if (!meta.default_branch) {
    // Default branch unresolved — cannot confirm the invariant; caller should
    // treat this as "not actionable" rather than guessing.
    return false;
  }
  return meta.base_ref === meta.default_branch;
}

/**
 * Apply the `awaiting-release` transition to every issue a merged PR closes.
 *
 * Resolves the closing-issue set via `adapter.get_pr_closing_issues` (T5,
 * lr-6857 — GraphQL `closingIssuesReferences`, the authoritative same-repo
 * source). Cross-repo `owner/repo#N` keyword refs are surfaced by that same
 * call but are NOT auto-close candidates (GitHub's keyword auto-close is
 * same-repo only) — they are skipped here, same as release_notify.js never
 * substitutes commit-message parsing for the GraphQL read.
 *
 * No-op (returns an empty result) if the PR was not merged to the default
 * branch — callers should check `isMergedToDefaultBranch` first, but this
 * function re-checks defensively so it is safe to call directly.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (must implement get_pr_closing_issues,
 *   get_item_labels, label_item, unlabel_item)
 * @param {object} prEvent - Normalized Event (type='pr')
 * @returns {Promise<{ applied: boolean, issues: {repo:string, number:number, labeled:boolean}[] }>}
 */
export async function applyMergeTransition(config, adapter, prEvent) {
  if (!isMergedToDefaultBranch(prEvent)) {
    return { applied: false, issues: [] };
  }

  const { closingIssues } = await adapter.get_pr_closing_issues(config, prEvent);

  const issues = [];
  for (const closing of closingIssues) {
    const targetRepo = `${closing.owner}/${closing.repo}`;
    const targetEvent = { repo: targetRepo, number: closing.number, url: closing.url };
    const labeled = await applyStatus(config, adapter, targetEvent, AWAITING_RELEASE_STATUS_VALUE);
    issues.push({ repo: targetRepo, number: closing.number, labeled });
  }

  return { applied: true, issues };
}

// ---------------------------------------------------------------------------
// PR-opened / ready-for-review transitions (T10, lr-9e35)
// ---------------------------------------------------------------------------

/**
 * Shared implementation for the two "PR is open and linked to an issue"
 * transitions (`applyPrOpenedTransition` -> in-progress, draft PRs;
 * `applyPrReadyForReviewTransition` -> in-review, non-draft PRs). Mutually
 * exclusive by construction: GitHub's own draft flag is the boundary between
 * them, mirroring the real `opened`/`ready_for_review` webhook pair (a PR
 * opened directly as non-draft goes straight to in-review; a draft PR that
 * later leaves draft state fires `ready_for_review`). This is also what makes
 * the poll path (which never sees a webhook `action`) safe to call
 * unconditionally on every open, unmerged PR each cycle: exactly one of the
 * two transitions is eligible for a given PR's current draft state, so there
 * is no double-apply race between them regardless of ingress path.
 *
 * Idempotent per issue via `applyStatus` (no-op if the target status is
 * already applied), and guarded against regressing an issue that has already
 * advanced past the target status (e.g. a stale poll re-observing an old,
 * already-in-review PR must never revert an issue's status back to
 * in-progress, and neither transition may revert `awaiting-release`/`released`).
 *
 * @param {object} config
 * @param {object} adapter
 * @param {object} prEvent      - Normalized Event (type='pr')
 * @param {string} statusValue  - bare status value to apply (e.g. 'in-progress')
 * @param {string[]} laterValues - bare status values that must never be regressed
 * @returns {Promise<{ applied: boolean, issues: {repo:string, number:number, labeled:boolean}[] }>}
 */
async function _applyLinkedIssueStatus(config, adapter, prEvent, statusValue, laterValues) {
  const { closingIssues } = await adapter.get_pr_closing_issues(config, prEvent);
  if (closingIssues.length === 0) {
    return { applied: false, issues: [] };
  }

  const issues = [];
  let anyLabeled = false;

  for (const closing of closingIssues) {
    const targetRepo = `${closing.owner}/${closing.repo}`;
    const targetEvent = { repo: targetRepo, number: closing.number, url: closing.url };

    const labeled = await applyStatus(config, adapter, targetEvent, statusValue, {
      noRegress: laterValues,
    });
    anyLabeled = anyLabeled || labeled;
    issues.push({ repo: targetRepo, number: closing.number, labeled });
  }

  return { applied: anyLabeled, issues };
}

/**
 * Apply the `in-progress` transition to every issue an open, draft, unmerged
 * PR closes.
 *
 * Resolves the closing-issue set via `adapter.get_pr_closing_issues` (T5,
 * lr-6857 — GraphQL `closingIssuesReferences`), the same authoritative source
 * `applyMergeTransition` uses. A PR with no linked issue is a no-op — omit the
 * trailer, no signal, no state change (same "don't fail closed on absence"
 * rule the plan applies to the merge/release paths).
 *
 * Only fires for a **draft** PR — a non-draft PR (opened ready for review, or
 * a draft that has since left draft state) is `applyPrReadyForReviewTransition`'s
 * responsibility instead, keeping the two transitions mutually exclusive by
 * construction (see `_applyLinkedIssueStatus`'s docblock).
 *
 * @param {object} config
 * @param {object} adapter - source adapter (must implement get_pr_closing_issues,
 *   get_item_labels, label_item, unlabel_item)
 * @param {object} prEvent - Normalized Event (type='pr')
 * @returns {Promise<{ applied: boolean, issues: {repo:string, number:number, labeled:boolean}[] }>}
 */
export async function applyPrOpenedTransition(config, adapter, prEvent) {
  if (prEvent?.type !== 'pr') {
    return { applied: false, issues: [] };
  }
  const meta = prEvent.metadata ?? {};
  if (meta.merged || !meta.draft) {
    return { applied: false, issues: [] };
  }

  return _applyLinkedIssueStatus(config, adapter, prEvent, IN_PROGRESS_STATUS_VALUE, [
    IN_REVIEW_STATUS_VALUE,
    AWAITING_RELEASE_STATUS_VALUE,
    'in-beta',
    'released',
  ]);
}

/**
 * Apply the `in-review` transition to every issue a non-draft, unmerged,
 * linked PR closes.
 *
 * Webhook delivery fires this on the exact `ready_for_review` action, or on
 * `opened` when a PR is created directly as non-draft (no separate
 * `ready_for_review` event fires in that case — GitHub only sends it when a
 * PR *transitions* out of draft, so a PR that was never a draft must reach
 * `in-review` via its `opened` delivery instead). Poll-path callers have no
 * such edge signal at all — this function is safe to call unconditionally on
 * any open, non-draft, unmerged PR because `_applyLinkedIssueStatus` is
 * idempotent and mutually exclusive with `applyPrOpenedTransition` by draft
 * state.
 *
 * A draft PR is excluded — draft status means work has not yet reached
 * review; `applyPrOpenedTransition` owns that case. A merged PR is handled
 * entirely by `applyMergeTransition`.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (must implement get_pr_closing_issues,
 *   get_item_labels, label_item, unlabel_item)
 * @param {object} prEvent - Normalized Event (type='pr')
 * @returns {Promise<{ applied: boolean, issues: {repo:string, number:number, labeled:boolean}[] }>}
 */
export async function applyPrReadyForReviewTransition(config, adapter, prEvent) {
  if (prEvent?.type !== 'pr') {
    return { applied: false, issues: [] };
  }
  const meta = prEvent.metadata ?? {};
  if (meta.merged || meta.draft) {
    return { applied: false, issues: [] };
  }

  return _applyLinkedIssueStatus(config, adapter, prEvent, IN_REVIEW_STATUS_VALUE, [
    AWAITING_RELEASE_STATUS_VALUE,
    'in-beta',
    'released',
  ]);
}

// ---------------------------------------------------------------------------
// Release transition
// ---------------------------------------------------------------------------

/**
 * Put an issue a stable release left open on the list of what waits (DD-022).
 * A failure throws, so the release is tried again.
 */
async function _keepWaiting(config, adapter, issue, releaseTag) {
  const id = `${issue.repo}#${issue.number}`;
  const event = (await adapter.get_item?.(config, { repo: issue.repo, number: issue.number }))
    ?? { id, type: 'issue', title: id, repo: issue.repo, number: issue.number, url: issue.url };
  await addLeftOpenItem(config, { event, release_tag: releaseTag });
}

/**
 * What a release does to one issue. Issues closed as not planned get nothing;
 * any other closed issue is told and labelled but left as it is.
 */
async function _tellIssue(config, adapter, releaseEvent, issue, dryRun) {
  const result = { repo: issue.repo, number: issue.number, posted: false, labeled: false, closed: false };
  if (issue.state === 'closed' && issue.state_reason === 'not_planned') {
    return { ...result, action: 'nothing: closed as not planned', body: null };
  }

  const prerelease = Boolean(releaseEvent.metadata?.prerelease);
  const notice = await applyReleaseNotice(
    config,
    adapter,
    {
      repo: issue.repo,
      number: issue.number,
      url: issue.url,
      version: releaseEvent.metadata?.tag_name,
      release_url: releaseEvent.url,
      prerelease,
    },
    { dryRun },
  );
  if (notice.refused) {
    return { ...result, action: 'nothing: the adapter cannot tell its own comments', body: null };
  }
  const closable = !prerelease && issue.state === 'open';
  const leftOpen = closable && notice.answered;
  const close = closable && !leftOpen;
  if (leftOpen) {
    console.log(`[lifecycle] ${issue.repo}#${issue.number} left open: a person wrote after the beta notice`);
  }
  if (leftOpen && !dryRun) {
    await _keepWaiting(config, adapter, issue, releaseEvent.metadata?.tag_name);
  }
  if (close && !dryRun) {
    await adapter.close_item_completed(config, { repo: issue.repo, number: issue.number, type: 'issue' });
  }

  const action = [
    notice.told ? 'comment already there' : 'comment',
    ...(notice.status ? [`label ${notice.status}`] : []),
    ...(notice.taken.length > 0 ? [`take off entries ${notice.taken.join(' ')}`] : []),
    ...(close ? ['close as completed'] : []),
    ...(leftOpen ? ['left open: a person wrote after the beta notice'] : []),
  ].join(', ');
  return {
    ...result,
    action,
    body: notice.body,
    posted: notice.posted,
    labeled: notice.labeled,
    closed: close && !dryRun,
  };
}

/**
 * Tell every issue of a release, one by one: a failed issue does not stop the
 * others. One that is gone or locked counts as handled; any other failure is
 * reported with `failed` and `error`. A rate limit is thrown.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (get_release_issues,
 *   close_item_completed, get_item when it has one, and what applyReleaseNotice needs)
 * @param {object} releaseEvent - Normalized Event (type='release')
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] - make no writing call
 * @returns {Promise<{ previous_tag: string|null, issues: object[] }>}
 */
export async function tellReleaseIssues(config, adapter, releaseEvent, { dryRun = false } = {}) {
  const tag = releaseEvent.metadata?.tag_name;
  const found = await adapter.get_release_issues(config, releaseEvent);
  if (found.previous_tag === null) {
    console.log(`[lifecycle] ${releaseEvent.repo} ${tag}: no release before it, nothing is posted`);
    return { previous_tag: null, issues: [] };
  }

  const issues = [];
  for (const issue of found.issues) {
    try {
      issues.push(await _tellIssue(config, adapter, releaseEvent, issue, dryRun));
    } catch (e) {
      if (e?.code === 'rate_limited') {
        throw e;
      }
      const permanent = PERMANENT_ISSUE_ERRORS.has(e?.code);
      console.warn(
        `[lifecycle] ${issue.repo}#${issue.number} not told of ${tag}` +
        `${permanent ? `, not tried again (${e.code})` : ''}: ${e.message}`,
      );
      issues.push({
        repo: issue.repo,
        number: issue.number,
        posted: false,
        labeled: false,
        closed: false,
        body: null,
        action: permanent ? `nothing: ${e.code}` : 'failed',
        ...(permanent ? {} : { failed: true, error: e.message }),
      });
    }
  }
  return { previous_tag: found.previous_tag, issues };
}

/**
 * Apply a published release to the issues of its own repository that the pull
 * requests merged into it close (DD-021). A prerelease comments and applies
 * `in-beta`; a stable release comments, applies `released` and closes. Release
 * notes are not read.
 *
 * @param {object} config
 * @param {object} adapter - as tellReleaseIssues, plus is_repo_in_watch_scope
 * @param {object} releaseEvent - Normalized Event (type='release')
 * @returns {Promise<{ applied: boolean, issues: object[] }>}
 * @throws when an issue failed in a way a later attempt can get past, so the
 *   release is retried; what was posted is then skipped
 */
export async function applyReleaseTransition(config, adapter, releaseEvent) {
  if (releaseEvent?.type !== 'release' || !adapter.is_repo_in_watch_scope(config, releaseEvent.repo)) {
    return { applied: false, issues: [] };
  }

  const { issues } = await tellReleaseIssues(config, adapter, releaseEvent);
  const failed = issues.filter((issue) => issue.failed);
  if (failed.length > 0) {
    throw new Error(
      `${failed.length} of ${issues.length} issue(s) not told: ${failed.map((i) => `#${i.number}`).join(', ')}`,
    );
  }
  return { applied: issues.some((i) => i.posted || i.labeled || i.closed), issues };
}

// ---------------------------------------------------------------------------
// Lifecycle cycle runner with rate-limit backoff and a record of work done
// ---------------------------------------------------------------------------

/**
 * Parse a `(Retry-After: Ns)` / `(resets in Ns)` hint appended by the
 * adapter's rate-limit error messages (src/adapters/github.js's
 * `_rateLimitHint`) into a millisecond duration.
 *
 * Adapter-agnostic by design: any adapter's rate-limited AdapterError can opt
 * into a precise backoff by appending one of these two hint shapes to its
 * message; an adapter that does not is still covered by
 * DEFAULT_RATE_LIMIT_BACKOFF_MS.
 *
 * @param {string} message
 * @returns {number|null} milliseconds, or null if no hint was found
 */
function _parseBackoffHintMs(message) {
  const retryAfterMatch = /Retry-After:\s*(\d+)s/.exec(message ?? '');
  if (retryAfterMatch) {
    return parseInt(retryAfterMatch[1], 10) * 1000;
  }
  const resetsInMatch = /resets in (\d+)s/.exec(message ?? '');
  if (resetsInMatch) {
    return parseInt(resetsInMatch[1], 10) * 1000;
  }
  return null;
}

/**
 * Create the state of a lifecycle poll loop. Callers (cli.js's cmdWatch/cmdRun)
 * own one instance for the process lifetime and pass it into every
 * `runLifecycleCycle` call.
 *
 * `backoffUntilMs` suppresses calls after a rate-limit answer. `seenOpenPrs`
 * (repo#number -> last-processed updated_at) skips an open PR that has not
 * changed; it is deliberately kept in memory only. `record` holds what was done
 * with merged PRs and releases (src/lifecycle_state.js), loaded from
 * `config.lifecycle_state` on the first cycle.
 *
 * @returns {{ backoffUntilMs: number, seenOpenPrs: Map<string, string>, record: object|null }}
 */
export function createLifecycleBackoffState() {
  return { backoffUntilMs: 0, seenOpenPrs: new Map(), record: null };
}

/** What `done` holds for a finished item. */
function _doneValue(event) {
  return (event.type === 'release' ? event.metadata?.published_at : event.metadata?.merged_at) ?? '';
}

/**
 * True for a release entry written by a version that recorded a digest of the
 * notes. Such a release never told anyone and must not start to.
 */
const _isDigest = (value) => /^[0-9a-f]{64}$/.test(value);

/** True for a listed merged PR or release that needs no call. */
function _isFinished(rec, event) {
  const key = itemKey(event);
  if (event.type === 'release') {
    return Object.hasOwn(rec.done, key);
  }
  return Object.hasOwn(rec.done, key) || Date.parse(event.metadata?.merged_at) < Date.parse(rec.since);
}

function _publishedMs(event) {
  return Date.parse(event.metadata?.published_at ?? event.created_at);
}

function _oldestFirst(events, timeOf) {
  return [...events].sort((a, b) => (timeOf(a) || 0) - (timeOf(b) || 0));
}

/**
 * Take the releases published before a repo's first run as done, without a
 * call. Returns how many per repo.
 */
function _baselineReleases(releases, recordFor) {
  const taken = new Map();
  for (const event of releases) {
    const rec = recordFor(event.repo);
    const key = itemKey(event);
    if (!Object.hasOwn(rec.done, key) && _publishedMs(event) < Date.parse(rec.baseline)) {
      markDone(rec, key, _doneValue(event));
      taken.set(event.repo, (taken.get(event.repo) ?? 0) + 1);
    }
  }
  return taken;
}

/**
 * A merged PR that only succeeded on a retry has just set its issues back to
 * awaiting release. Forget the releases published since its merge, so they are
 * routed again after it.
 */
function _redoReleasesSince(rec, releases, mergedAt) {
  const mergedMs = Date.parse(mergedAt);
  for (const release of releases) {
    const key = itemKey(release);
    if (_publishedMs(release) >= mergedMs && !_isDigest(rec.done[key])) {
      delete rec.done[key];
    }
  }
}

/**
 * Run one lifecycle poll cycle: route each merged PR and published release once,
 * and each open PR when it has changed, through `routeFn`.
 *
 * What was done is recorded per repo and kept across restarts, so a merged PR or
 * release costs its calls once (DD-019). A first run for a repo looks back 24
 * hours only. Items are routed oldest first: merged PRs, releases, open PRs.
 *
 * A `rate_limited` error stops the cycle and suppresses further ones until the
 * window named by the error (else 1 hour) elapses. Any other error puts that
 * one item into retry with a growing wait, and the others go on. The record is
 * written before the cycle ends on every path.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (must implement list_lifecycle_events
 *   and everything routeFn's transitions require)
 * @param {(config: object, event: object, adapter: object) => Promise<object>} routeFn
 *   - event router (cli.js's `routeEvent`); injected rather than imported to
 *     avoid a lifecycle.js -> cli.js import (cli.js already imports
 *     lifecycle.js — a reverse import would cycle).
 * @param {ReturnType<typeof createLifecycleBackoffState>} state - mutable, one
 *   instance per process, shared across calls
 * @returns {Promise<{
 *   merged_prs: number, releases: number, open_prs: number,
 *   open_prs_skipped_unchanged: number, already_done: number, failed: number,
 *   applied: number, skipped_backoff: boolean, rate_limited: boolean,
 * }>} merged_prs and releases count the items routed in this cycle
 */
export async function runLifecycleCycle(config, adapter, routeFn, state) {
  const result = {
    merged_prs: 0,
    releases: 0,
    open_prs: 0,
    open_prs_skipped_unchanged: 0,
    already_done: 0,
    failed: 0,
    applied: 0,
    skipped_backoff: false,
    rate_limited: false,
  };
  if (Date.now() < state.backoffUntilMs) {
    return { ...result, skipped_backoff: true };
  }

  state.record ??= await loadRecord(config.lifecycle_state);
  const newRepos = new Set();
  const recordFor = (repo) => {
    const { rec, created } = ensureRepo(state.record, repo, Date.now());
    if (created) {
      newRepos.add(repo);
    }
    return rec;
  };

  const { mergedPrs, releases, openPrs = [] } = await adapter.list_lifecycle_events(
    config,
    (repo) => recordFor(repo).since,
  );

  const baselined = _baselineReleases(releases, recordFor);
  for (const repo of new Set([...newRepos, ...baselined.keys()])) {
    console.log(
      `[lifecycle] first run: repo=${repo} since=${recordFor(repo).baseline} ` +
      `older_releases_taken_as_done=${baselined.get(repo) ?? 0} (merged PRs before since are not looked at)`,
    );
  }

  const changedOpenPrs = openPrs.filter(
    (event) => state.seenOpenPrs.get(`${event.repo}#${event.number}`) !== event.metadata?.updated_at,
  );
  result.open_prs = openPrs.length;
  result.open_prs_skipped_unchanged = openPrs.length - changedOpenPrs.length;

  const items = [
    ..._oldestFirst(mergedPrs, (e) => Date.parse(e.metadata?.merged_at)),
    ..._oldestFirst(releases, _publishedMs),
    ...changedOpenPrs,
  ];
  const openSet = new Set(openPrs);

  try {
    for (const event of items) {
      const isOpen = openSet.has(event);
      const rec = recordFor(event.repo);
      const key = isOpen ? openItemKey(event) : itemKey(event);

      if (!isOpen && _isFinished(rec, event)) {
        result.already_done += 1;
        continue;
      }
      if (isWaiting(rec, key, Date.now())) {
        continue;
      }

      try {
        const routed = await routeFn(config, event, adapter);
        if (routed.applied) {
          result.applied += 1;
        }
        if (isOpen) {
          state.seenOpenPrs.set(`${event.repo}#${event.number}`, event.metadata?.updated_at);
          delete rec.retry[key];
        } else {
          if (event.type === 'pr' && rec.retry[key]) {
            _redoReleasesSince(rec, releases.filter((r) => r.repo === event.repo), event.metadata?.merged_at);
          }
          markDone(rec, key, _doneValue(event));
          result[event.type === 'release' ? 'releases' : 'merged_prs'] += 1;
        }
      } catch (e) {
        if (e?.code === 'rate_limited') {
          const hintMs = _parseBackoffHintMs(e.message);
          state.backoffUntilMs = Date.now() + (hintMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
          result.rate_limited = true;
          break; // stop burning remaining budget on calls that will also fail
        }
        const at = event.type === 'pr' && !isOpen ? event.metadata?.merged_at : undefined;
        const waitMs = markFailed(rec, key, at, Date.now());
        result.failed += 1;
        console.warn(
          `[lifecycle] ${event.id} failed (attempt ${rec.retry[key].attempts}), ` +
          `retrying in ${waitMs / 1000}s: ${e.message}`,
        );
      }
    }
  } finally {
    for (const [repo, rec] of Object.entries(state.record.repos)) {
      const listed = mergedPrs.filter((e) => e.repo === repo);
      if (listed.length > 0) {
        advanceSince(rec, listed);
      }
      pruneOpenRetries(rec, new Set(openPrs.filter((e) => e.repo === repo).map(openItemKey)));
    }
    await saveRecord(state.record);
  }

  return result;
}
