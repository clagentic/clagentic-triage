#!/usr/bin/env node
/**
 * CLI entry point for clagentic-triage.
 *
 * Hand-rolled argument parser — no external dep on commander or yargs.
 * Follows the clagentic CLI Naming Standard: binary is clagentic-triage,
 * env prefix is CLAGENTIC_TRIAGE_*, config at ~/.config/clagentic/triage/config.json.
 */

import { argv } from 'node:process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig, ConfigError } from './config/loader.js';
import { listItems, readAll, resolveItem, markItem, getLifecycleState, QueueError } from './queue.js';
import { replyToIssue } from './reply.js';
import { parseDuration, waitingAtLeast, buildReview } from './review.js';
import { runPipeline, processEvent, _applyLabels, _fetchThread } from './pipeline.js';
import { ASSESSMENT_FAILED_REASON } from './assessment_retry.js';
import { loadEnvFile, EnvFileError } from './env_file.js';
import { startWebhookServer } from './webhooks/server.js';
import { startStatusHookServer } from './status_hook.js';
import { dispatch } from './dispatchers/index.js';
import { applyAcceptedOnDispatch } from './status_transition.js';
import { check_token_scopes } from './adapters/github.js';
import {
  isMergedToDefaultBranch,
  applyMergeTransition,
  applyReleaseTransition,
  tellReleaseIssues,
  applyPrOpenedTransition,
  applyPrReadyForReviewTransition,
  createLifecycleBackoffState,
  runLifecycleCycle,
} from './lifecycle.js';
import { checkStaleNeedsInfo } from './stale.js';
import { isActionClassValidForType, mismatchMessage, validClassesForType } from './action_classes.js';

// NOTE(RT-009): the `hooks` config field is stored but not yet dynamically
// imported. When hook module loading is implemented, apply _validate_module_path
// from src/dispatchers/index.js before any import() of operator-supplied hook
// module paths — same confinement rules as dispatcher modules.

// Action classes that modify repository state. An over-privileged PAT
// combined with any of these in auto_approve creates a significant blast radius.
const WRITE_ACTION_CLASSES = new Set(['respond', 'close', 'request_changes', 'approve', 'dispatch']);

/**
 * After a scope check, warn prominently when a broad-scope PAT is paired with
 * write auto_approve classes and the operator has not explicitly acknowledged
 * the risk via allow_overprivileged_token.
 *
 * Does NOT block startup — the right response is a loud, unmissable warning
 * so operators notice without breaking existing deployments that use broad
 * PATs intentionally.
 *
 * @param {object} scopeResult - Return value of check_token_scopes()
 * @param {object} config
 */
function _warnIfOverprivilegedWithWriteActions(scopeResult, config) {
  if (!scopeResult.ok || !scopeResult.warned) {
    return;
  }
  // App tokens are already scoped by installation — only warn for PAT deployments.
  if (config.source?.github_app_id) {
    return;
  }
  const hasWriteAutoAction = (config.auto_approve ?? []).some((c) => WRITE_ACTION_CLASSES.has(c));
  if (!hasWriteAutoAction) {
    return;
  }
  if (config.allow_overprivileged_token) {
    return;
  }
  process.stderr.write(
    '[clagentic:triage] WARNING: over-privileged GitHub token is paired with write auto_approve ' +
    `classes (${(config.auto_approve ?? []).filter((c) => WRITE_ACTION_CLASSES.has(c)).join(', ')}). ` +
    'A compromised or stolen token can take write actions across every repo in scope. ' +
    'Switch to a fine-grained token scoped to specific repos (see docs/GITHUB_APP.md), or set ' +
    '"allow_overprivileged_token": true in your config to silence this warning if this is intentional.\n',
  );
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/** Flags that never take a value, so they can stand before a positional. */
const BARE_FLAGS = new Set(['dry-run', 'json']);

/**
 * Parse process.argv into { command, args, flags }.
 * flags is a Map of flagName -> value (boolean true for bare flags).
 *
 * @param {string[]} argv  - process.argv
 * @returns {{ command: string, args: string[], flags: Map<string,string|boolean> }}
 */
function parseArgv(argv) {
  // argv[0] = node binary, argv[1] = script path
  const tokens = argv.slice(2);
  const flags = new Map();
  const positional = [];

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.startsWith('--')) {
      const name = tok.slice(2);
      const next = tokens[i + 1];
      if (!BARE_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) {
        flags.set(name, next);
        i += 2;
      } else {
        flags.set(name, true);
        i += 1;
      }
    } else {
      positional.push(tok);
      i += 1;
    }
  }

  const command = positional[0] ?? 'help';
  const args = positional.slice(1);
  return { command, args, flags };
}

// ---------------------------------------------------------------------------
// Config loading helper
// ---------------------------------------------------------------------------

/**
 * Load config, treating a missing config file gracefully when no explicit
 * --config path was given (e.g. for review/approve/reject commands that only
 * need the queue path from defaults).
 *
 * @param {Map<string,string|boolean>} flags
 * @returns {Promise<object>}
 */
async function getConfig(flags) {
  const configPath = flags.get('config');
  try {
    if (typeof configPath === 'string') {
      return await loadConfig({ configPath });
    }
    return await loadConfig();
  } catch (err) {
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function out(msg) {
  process.stdout.write(msg + '\n');
}

function err(msg) {
  process.stderr.write(msg + '\n');
}

/**
 * The lines for an item whose model call failed: its fallback verdict and
 * confidence are not a judgment, so the cause and the retry state stand in.
 *
 * @param {object} item
 * @returns {string}
 */
function formatUnassessed(item) {
  const cause = item.assessment?.assessment_failed;
  const { attempts = '?', next_at = null } = item.retry ?? {};
  let next = '';
  if (item.status === 'pending') {
    next = next_at === null ? ' limit reached, not retried' : ` next_try=${next_at}`;
  }
  return `  no assessment was made: ${cause?.code ?? '?'}: ${cause?.message ?? '?'}\n`
    + `  attempts=${attempts}${next} reason=${item.queue_reason} status=${item.status}`;
}

/**
 * Format a single queue item as a human-readable summary line.
 *
 * @param {object} item
 * @returns {string}
 */
function formatItem(item) {
  const title = item.event?.title ?? item.event?.id ?? '(no title)';
  if (item.assessment?.not_assessed) {
    const release = item.release_tag ? ` release=${item.release_tag}` : '';
    return `[${item.id}] ${title}\n  no assessment was made; reason=${item.queue_reason}${release} status=${item.status}`;
  }
  if (item.queue_reason === ASSESSMENT_FAILED_REASON) {
    return `[${item.id}] ${title}\n${formatUnassessed(item)}`;
  }
  const verdict = item.assessment?.verdict ?? '(no verdict)';
  const confidence =
    typeof item.assessment?.confidence === 'number'
      ? item.assessment.confidence.toFixed(2)
      : '?';
  const reason = item.queue_reason ?? '(unknown)';
  return `[${item.id}] ${title}\n  verdict=${verdict} confidence=${confidence} reason=${reason} status=${item.status}`;
}

// ---------------------------------------------------------------------------
// Adapter loading
// ---------------------------------------------------------------------------

/**
 * Load the source adapter named by config and return it as a plain object.
 *
 * Spreads the full adapter module rather than cherry-picking methods. The
 * webhook server needs the webhook interface (verify_webhook, get_delivery_id,
 * normalize_webhook, is_bot_sender) in addition to the poll/action methods; a
 * hand-maintained subset silently drifts from the adapter interface and leaves
 * webhook methods undefined at runtime. Exported so the wiring contract can be
 * tested without spawning the CLI.
 *
 * @param {object} config
 * @returns {Promise<object>} the adapter (all named exports of the module)
 */
export async function loadAdapter(config) {
  const adapterModule = await import(`./adapters/${config.source.adapter}.js`);
  return { ...adapterModule };
}

/**
 * Apply an operator-approved item's assessed labels through the pipeline's
 * single label path (_applyLabels: trusted-axis filter + enforceSingleStatus).
 *
 * An operator decision is not gated by config.auto_label — that gate only
 * governs labels applied to a queued item before anyone has looked at it, so
 * resultStatus 'approved' bypasses it. Runs after the action classes, and a
 * label failure only warns: the actions already executed cannot be undone and
 * the item must still resolve.
 *
 * @param {object} config
 * @param {object} item     - queue item ({ event, assessment })
 * @param {() => Promise<object>} getAdapter - resolves the adapter; called inside
 *   the guarded step so a load failure also only warns
 * @returns {Promise<void>}
 */
async function applyApprovedLabels(config, item, getAdapter) {
  const labels = item.assessment?.suggested_action?.labels;
  if (!Array.isArray(labels) || labels.length === 0) {
    return;
  }
  try {
    const adapter = await getAdapter();
    if (typeof adapter.label_item !== 'function' || typeof adapter.get_item_labels !== 'function') {
      return;
    }
    if (await _applyLabels(config, item.event, item.assessment, adapter, 'approved')) {
      // Recorded so the poll's backfill never re-applies what an operator decision applied.
      await markItem(config, item.id, { labels_applied_at: new Date().toISOString() });
    }
  } catch (e) {
    err(
      `[clagentic-triage] warning: labels not applied for event ${item.event?.id ?? '(unknown)'}: ${e.message}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Event routing (T6, lr-d557)
// ---------------------------------------------------------------------------

/**
 * Route a single normalized Event to either a lifecycle transition (merged PR,
 * published release) or the LLM-assessment pipeline (issue/PR triage).
 *
 * Lifecycle events are deterministic state transitions, not something an LLM
 * should assess — they never reach enrich/assess (src/lifecycle.js docblock).
 * Both ingress paths (webhook `onEvent`, poll `tick`) call this single
 * function so the branch lives in exactly one place.
 *
 * @param {object} config
 * @param {object} event   - Normalized Event
 * @param {object} adapter - source adapter
 * @returns {Promise<object>} a summary object for logging — shape varies by branch
 */
export async function routeEvent(config, event, adapter) {
  if (event.type === 'release') {
    const result = await applyReleaseTransition(config, adapter, event);
    return { kind: 'release', event_id: event.id, ...result };
  }

  if (event.type === 'pr' && isMergedToDefaultBranch(event)) {
    const result = await applyMergeTransition(config, adapter, event);
    return { kind: 'merge', event_id: event.id, ...result };
  }

  // T10 (lr-9e35): PR-opened -> in-progress (draft PRs), PR ready-for-review ->
  // in-review (non-draft PRs). Both are checked ahead of the LLM pipeline for
  // the same reason merge/release are: these are deterministic facts about a
  // PR's linkage/state, not something to assess. The two are mutually
  // exclusive by the PR's draft flag (src/lifecycle.js's
  // _applyLinkedIssueStatus docblock), so exactly one branch is eligible for
  // any given PR event — no double-apply race between them.
  if (event.type === 'pr') {
    const kind = event.metadata?.draft ? 'pr_opened' : 'pr_ready_for_review';
    const transition = event.metadata?.draft ? applyPrOpenedTransition : applyPrReadyForReviewTransition;
    const result = await transition(config, adapter, event);
    if (result.issues.length > 0) {
      return { kind, event_id: event.id, ...result };
    }
  }

  // lr-af2104: events reaching this point may have arrived via a path that
  // does not pre-filter bot/internal actors — specifically
  // `list_lifecycle_events`'s `openPrs` (T10, lr-9e35), which is deliberately
  // unfiltered at fetch time because its primary purpose is the deterministic
  // transition above, not LLM-assessed triage. A PR with no linked issue
  // falls through to here instead of returning above, so without this check
  // a crew-bot or the operator's own PR reaches the pending queue even though
  // the exact same PR would have been dropped by `list_events`/the webhook
  // server's own DD-005/DD-008 filters. Applying the same combined gate here
  // is a no-op for events that already passed it (list_events, webhook) and
  // closes the gap for events that did not.
  if (typeof adapter.event_allowed === 'function' && !adapter.event_allowed(config, event)) {
    return { kind: 'triage', event_id: event.id, status: 'ignored', reason: 'actor_or_bot' };
  }

  const result = await processEvent(config, event, adapter);
  return { kind: 'triage', ...result };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdWatch(flags, deps = {}) {
  const config = await getConfig(flags);

  // RT-006: warn on over-privileged tokens before entering the loop.
  const scopeResult = await check_token_scopes(config);
  if (!scopeResult.ok) {
    err(`[clagentic:triage] WARNING: Could not verify GitHub token scopes: ${scopeResult.error}`);
  }
  _warnIfOverprivilegedWithWriteActions(scopeResult, config);

  const intervalSec = flags.has('interval')
    ? parseInt(flags.get('interval'), 10)
    : (config.source?.poll_interval_seconds ?? 60);
  const adapter = await (deps.loadAdapter ?? loadAdapter)(config);

  let webhookServer = null;
  let statusHookServer = null;

  // Webhook mode: if webhooks.enabled, start the inbound webhook server so that
  // real-time deliveries from GitHub feed directly into the pipeline.
  // The poll loop continues running in parallel as a fallback (e.g. for events
  // that arrived while the process was down). The webhook replay set de-dups
  // within the webhook path only; cross-path (webhook vs poll) dedup is the
  // pipeline's responsibility. Operators who want webhook-only delivery set
  // poll_interval_seconds to a large value.
  if (config.webhooks?.enabled) {
    const webhookOnEvent = async (event) => {
      const result = await routeEvent(config, event, adapter);
      if (result.kind === 'triage') {
        out(`[clagentic-triage] webhook event: id=${result.event_id} status=${result.status}`);
      } else {
        out(
          `[clagentic-triage] webhook lifecycle event: kind=${result.kind} id=${result.event_id} ` +
          `applied=${result.applied} issues=${result.issues.length}`,
        );
      }
    };
    webhookServer = await startWebhookServer(config, adapter, { onEvent: webhookOnEvent });
    const addr = webhookServer.address();
    out(`[clagentic-triage] webhook server started on ${addr.address}:${addr.port}`);
  }

  // Status-hook mode (T3, lr-f848): if status_hooks.enabled, start the inbound
  // "task shipped" callback server so any configured dispatcher backend can
  // report a task's terminal state back to the originating issue/PR.
  if (config.status_hooks?.enabled) {
    statusHookServer = await startStatusHookServer(config, adapter);
    const addr = statusHookServer.address();
    out(`[clagentic-triage] status-hook server started on ${addr.address}:${addr.port}`);
  }

  out(`[clagentic-triage] watch: polling every ${intervalSec}s. Ctrl-C to stop.`);

  // One instance for the process lifetime, shared across every tick() call: the
  // rate-limit backoff and the record of work done (see runLifecycleCycle).
  const lifecycleBackoff = createLifecycleBackoffState();

  const tick = async () => {
    try {
      const events = await adapter.list_events(config);
      const { dispatched, queued, errors, assessment_failed } = await runPipeline(config, events, adapter);
      out(
        `[clagentic-triage] cycle: dispatched=${dispatched.length} queued=${queued.length} errors=${errors.length} ` +
        `assessment_failed=${assessment_failed.length}`,
      );
    } catch (e) {
      err(`[clagentic-triage] cycle error: ${e.message}`);
    }

    // Lifecycle poll (T6 lr-d557, T10 lr-9e35): merged PRs, published releases,
    // and open PRs (opened/ready-for-review) are deterministic transitions,
    // not LLM-assessed — routed directly to src/lifecycle.js, never through
    // runPipeline/processEvent. Optional on adapters that do not implement
    // list_lifecycle_events (interface is additive; other adapters may not
    // have it yet).
    if (typeof adapter.list_lifecycle_events === 'function') {
      try {
        const result = await runLifecycleCycle(config, adapter, routeEvent, lifecycleBackoff);
        if (result.skipped_backoff) {
          out(
            `[clagentic-triage] lifecycle cycle: skipped (rate-limit backoff active until ` +
            `${new Date(lifecycleBackoff.backoffUntilMs).toISOString()})`,
          );
        } else {
          out(
            `[clagentic-triage] lifecycle cycle: merged_prs=${result.merged_prs} releases=${result.releases} ` +
            `open_prs=${result.open_prs} (skipped_unchanged=${result.open_prs_skipped_unchanged}) ` +
            `already_done=${result.already_done} failed=${result.failed} applied=${result.applied}` +
            (result.rate_limited
              ? ` (rate limited mid-cycle; backing off until ${new Date(lifecycleBackoff.backoffUntilMs).toISOString()})`
              : ''),
          );
        }
      } catch (e) {
        err(`[clagentic-triage] lifecycle cycle error: ${e.message}`);
      }
    }

    // Stale needs-info auto-close (T10, lr-9e35) — see cmdRun for rationale.
    try {
      const staleResult = await checkStaleNeedsInfo(config, adapter);
      out(
        `[clagentic-triage] stale needs-info: checked=${staleResult.checked} warned=${staleResult.warned} ` +
        `closed=${staleResult.closed}`,
      );
    } catch (e) {
      err(`[clagentic-triage] stale needs-info check error: ${e.message}`);
    }
  };

  // The next cycle is scheduled only when the one before has ended, so no two
  // run at once however long one takes.
  let timer = null;
  let stopped = false;
  const cycle = async () => {
    try {
      await tick();
    } catch (e) {
      err(`[clagentic-triage] cycle error: ${e.message}`);
    }
    if (!stopped) {
      timer = setTimeout(cycle, intervalSec * 1000);
    }
  };

  await cycle();

  // Single teardown handler tears down both the poll timer and (if running)
  // the webhook server.
  process.on('SIGINT', () => {
    stopped = true;
    clearTimeout(timer);
    if (webhookServer) {
      webhookServer.close();
    }
    if (statusHookServer) {
      statusHookServer.close();
    }
    out('[clagentic-triage] watch: stopped.');
    process.exit(0);
  });
}

async function cmdRun(flags) {
  const config = await getConfig(flags);

  // RT-006: warn on over-privileged tokens before the run pass.
  const scopeResult = await check_token_scopes(config);
  if (!scopeResult.ok) {
    err(`[clagentic:triage] WARNING: Could not verify GitHub token scopes: ${scopeResult.error}`);
  }
  _warnIfOverprivilegedWithWriteActions(scopeResult, config);

  const adapter = await loadAdapter(config);

  const events = await adapter.list_events(config);
  const { dispatched, queued, errors, assessment_failed } = await runPipeline(config, events, adapter);

  out(
    `[clagentic-triage] run complete: dispatched=${dispatched.length} queued=${queued.length} errors=${errors.length} ` +
    `assessment_failed=${assessment_failed.length}`,
  );

  // Lifecycle poll (T6 lr-d557, T10 lr-9e35) — see cmdWatch's tick for the
  // rationale on routing these outside runPipeline. A single-pass command
  // gets a fresh backoff state each invocation (no persistent process to
  // share it across cycles), but still benefits from runLifecycleCycle's
  // mid-cycle short-circuit on a rate-limit hit (lr-b3a052).
  let lifecycleFailed = 0;
  if (typeof adapter.list_lifecycle_events === 'function') {
    const lifecycleBackoff = createLifecycleBackoffState();
    const result = await runLifecycleCycle(config, adapter, routeEvent, lifecycleBackoff);
    lifecycleFailed = result.failed;
    out(
      `[clagentic-triage] lifecycle run: merged_prs=${result.merged_prs} releases=${result.releases} ` +
      `open_prs=${result.open_prs} already_done=${result.already_done} failed=${result.failed} ` +
      `applied=${result.applied}` +
      (result.rate_limited ? ' (rate limited mid-run)' : ''),
    );
  }

  // Stale needs-info auto-close (T10, lr-9e35) — deterministic idle-close, not
  // LLM-assessed. Runs after the lifecycle poll so a PR event that just moved
  // an issue off needs-info in this same pass is reflected before the stale
  // check reads live labels.
  try {
    const staleResult = await checkStaleNeedsInfo(config, adapter);
    out(
      `[clagentic-triage] stale needs-info: checked=${staleResult.checked} warned=${staleResult.warned} ` +
      `closed=${staleResult.closed}`,
    );
  } catch (e) {
    err(`[clagentic-triage] stale needs-info check error: ${e.message}`);
  }

  if (errors.length > 0 || lifecycleFailed > 0) {
    process.exit(1);
  }
}

async function cmdReview(flags, deps = {}) {
  const olderArg = flags.get('older-than');
  const olderMs = olderArg === undefined ? null : parseDuration(olderArg);
  if (olderArg !== undefined && olderMs === null) {
    err('clagentic-triage review: --older-than takes a whole number with m, h or d, for example 90m or 2d');
    process.exit(1);
    return;
  }

  const config = await getConfig(flags);
  const statusArg = flags.get('status');
  const statusFilter = typeof statusArg === 'string' ? [statusArg] : ['pending'];

  const listed = await listItems(config, { status: statusFilter });
  const items = olderMs === null ? listed : waitingAtLeast(listed, olderMs);

  if (flags.has('json')) {
    const report = await buildReview(config, items, () => (deps.loadAdapter ?? loadAdapter)(config));
    out(JSON.stringify(report));
    return;
  }

  if (items.length === 0) {
    out(`No items with status: ${statusFilter.join(', ')}`);
    return;
  }

  out(`${items.length} item(s) with status: ${statusFilter.join(', ')}\n`);
  for (const item of items) {
    out(formatItem(item));
  }
}

/**
 * Report an issue's current lifecycle state, derived live from its GitHub
 * labels (T7, lr-f0f2) rather than any local/parallel store — see
 * src/queue.js's getLifecycleState for the rationale.
 *
 * @param {string[]} args  - [repo, number], e.g. ["owner/repo", "42"]
 * @param {Map<string,string|boolean>} flags
 */
async function cmdState(args, flags) {
  const repo = args[0];
  const numberArg = args[1];
  const number = Number.parseInt(numberArg, 10);

  if (!repo || !numberArg || Number.isNaN(number)) {
    err('Usage: clagentic-triage state <owner/repo> <number> [--config <path>]');
    process.exit(1);
  }

  const config = await getConfig(flags);
  const adapter = await loadAdapter(config);

  const { status, labels } = await getLifecycleState(config, adapter, { repo, number });

  if (status === null) {
    out(`${repo}#${number}: no status/* label present (labels: ${labels.join(', ') || '(none)'})`);
    return;
  }

  out(`${repo}#${number}: status=${status} (labels: ${labels.join(', ')})`);
}

/**
 * Exit non-zero, naming the item's status, when it is not pending. approve and
 * override run action classes (post, close, dispatch) before resolveItem would
 * refuse a resolved item, so the check must come first or a resolved item's
 * actions run a second time.
 *
 * @param {string} verb
 * @param {object} item
 */
function refuseResolved(verb, item) {
  if (item.status === 'pending') {
    return;
  }
  err(
    `clagentic-triage ${verb}: item ${item.id} is not pending (status: ${item.status}); ` +
    `use 'clagentic-triage label ${item.id}' to re-apply its labels or ` +
    `'clagentic-triage retriage ${item.id}' to assess it again`,
  );
  process.exit(1);
}

/**
 * Apply a stored item's suggested labels, for an item in any status. Runs no
 * action class and does not change the item: it is the mechanism for labels
 * that were never applied to a resolved item.
 */
async function cmdLabel(args, flags, deps = {}) {
  const id = args[0];
  if (!id) {
    err('Usage: clagentic-triage label <id> [--config <path>]');
    process.exit(1);
  }

  const config = await getConfig(flags);
  const item = (await readAll(config)).find((i) => i.id === id);
  if (!item) {
    err(`No item found with id: ${id}`);
    process.exit(1);
  }

  const labels = item.assessment?.suggested_action?.labels;
  if (!Array.isArray(labels) || labels.length === 0) {
    out(`Nothing to label: ${item.id} has no suggested labels (status unchanged: ${item.status})`);
    return;
  }

  await applyApprovedLabels(config, item, () => (deps.loadAdapter ?? loadAdapter)(config));
  out(`Labelled: ${item.id} (labels=${labels.join(',')}; status unchanged: ${item.status})`);
}

/**
 * Assess an item's event again with its current comments folded in, through
 * the same construction the poll uses (processEvent). A pending item is then
 * superseded; a resolved one is left as is and linked from the fresh item.
 */
async function cmdRetriage(args, flags, deps = {}) {
  const id = args[0];
  if (!id) {
    err('Usage: clagentic-triage retriage <id> [--config <path>]');
    process.exit(1);
  }

  const config = await getConfig(flags);
  const item = (await readAll(config)).find((i) => i.id === id);
  if (!item) {
    err(`No item found with id: ${id}`);
    process.exit(1);
  }

  const adapter = await (deps.loadAdapter ?? loadAdapter)(config);
  // The stored comment_count is from queue time; retriage is a forced re-check of
  // the current thread, so it must never gate the fetch.
  const comments = await _fetchThread(config, { ...item.event, comment_count: undefined }, adapter);

  // A failed call records nothing, so it cannot hide the older entry behind a fresh one.
  const result = await processEvent(config, item.event, adapter, {
    comments, reassessedFrom: item.id, queueFailure: false,
  });
  if (result.status === 'assessment_failed') {
    const { code, message } = result.assessment.assessment_failed;
    err(`clagentic-triage retriage: no assessment was made for ${item.id}: ${code}: ${message}; the item is unchanged`);
    process.exit(1);
  }
  if (result.status === 'error') {
    err(`clagentic-triage retriage: assessment failed for ${item.id}: ${result.error}`);
    process.exit(1);
  }

  let disposition = `left unchanged (status: ${item.status})`;
  if (item.status === 'pending') {
    await resolveItem(config, item.id, { action: 'superseded' });
    disposition = 'superseded';
  }
  out(`Retriaged: ${item.id} -> ${result.status}${result.queue_reason ? ` (${result.queue_reason})` : ''}; old item ${disposition}`);
}

async function cmdApprove(args, flags, deps = {}) {
  const id = args[0];
  if (!id) {
    err('Usage: clagentic-triage approve <id> [--config <path>]');
    process.exit(1);
  }

  const config = await getConfig(flags);

  // Read the item before resolving so we can inspect its action class.
  const all = await readAll(config);
  const item = all.find((i) => i.id === id);

  if (!item) {
    err(`No item found with id: ${id}`);
    process.exit(1);
  }
  refuseResolved('approve', item);

  const adapter = await (deps.loadAdapter ?? loadAdapter)(config);
  const suggestedAction = item.assessment?.suggested_action ?? {};
  // T7 (lr-f0f2): a held item may name more than one action class — execute
  // every one of them in order, same as the auto-approve path in pipeline.js.
  // suggested_action.class (legacy singular) is still accepted for items that
  // were queued before this migration and never re-assessed.
  const actionClasses = Array.isArray(suggestedAction.classes)
    ? suggestedAction.classes
    : typeof suggestedAction.class === 'string'
      ? [suggestedAction.class]
      : [];
  const body = suggestedAction.body ?? '';
  let dispatchResults = null;

  // Execution-boundary validation (lr-757a69): reject an action-class/
  // event-type mismatch before any adapter call, with a message naming the
  // valid classes for this item's type. Without this, an invalid class (e.g.
  // 'approve' on an issue — model non-compliance with the assessor's PR-only
  // constraint, lr-4717) reaches adapter.approve_pr and fails there with a
  // raw AdapterError instead of a legible, actionable CLI error.
  const eventType = item.event?.type;
  for (const actionClass of actionClasses) {
    if (!isActionClassValidForType(actionClass, eventType)) {
      err(`clagentic-triage approve: ${mismatchMessage(actionClass, eventType)}`);
      process.exit(1);
    }
  }

  // Execute the adapter action(s) that were held for human approval.
  for (const actionClass of actionClasses) {
    switch (actionClass) {
      case 'respond':
        await adapter.post_comment(config, item.event, body);
        break;
      case 'request_changes':
        await adapter.request_changes(config, item.event, body);
        break;
      case 'approve':
        await adapter.approve_pr(config, item.event);
        break;
      case 'close':
        await adapter.close_item(config, item.event);
        break;
      case 'dispatch':
        // Fire all configured dispatchers.
        dispatchResults = await dispatch(config, item.event, item.assessment);
        break;
      case 'escalate':
      default:
        // Nothing to execute — approval just records the human decision.
        break;
    }
  }

  await applyApprovedLabels(config, item, async () => adapter);
  await applyAcceptedOnDispatch(config, item.event, async () => adapter, dispatchResults);

  const updated = await resolveItem(config, id, { action: 'approved', dispatch_results: dispatchResults });
  out(`Approved and dispatched: ${updated.id} (actions=${actionClasses.join(',') || '(none)'})`);
}

/** Classes override records and does not execute. */
const NOT_CARRIED_OUT_BY_OVERRIDE = new Set(['respond', 'close', 'request_changes', 'approve']);

async function cmdOverride(args, flags, deps = {}) {
  const id = args[0];
  const actionClass = flags.get('action');

  if (!id) {
    err('Usage: clagentic-triage override <id> --action <class> [--config <path>]');
    process.exit(1);
  }
  if (typeof actionClass !== 'string') {
    err('--action <class> is required for override. Valid classes: respond, close, request_changes, dispatch, escalate, approve (approve/request_changes are PR-only — see docs/ACTION_CLASSES.md)');
    process.exit(1);
  }

  const config = await getConfig(flags);

  // Execution-boundary validation (lr-757a69): look up the item once so the
  // override's action class can be checked against the item's event type
  // before anything executes — same rationale as cmdApprove's pre-flight
  // check. Fetching the item here (rather than only when actionClass ===
  // 'dispatch', as before) means an override to 'approve' on an issue is
  // rejected with a clear message instead of reaching adapter.approve_pr.
  const all = await readAll(config);
  const item = all.find((i) => i.id === id);
  if (item) {
    refuseResolved('override', item);
  }
  if (item && !isActionClassValidForType(actionClass, item.event?.type)) {
    err(`clagentic-triage override: ${mismatchMessage(actionClass, item.event?.type)}`);
    process.exit(1);
  }

  // When the operator overrides to 'dispatch', run dispatchers before resolving
  // so the results are recorded on the queue entry.
  // dispatch() handles per-dispatcher errors internally — it never throws.
  let dispatchResults = null;
  if (actionClass === 'dispatch' && item) {
    dispatchResults = await dispatch(config, item.event, item.assessment);
  }

  if (item) {
    await applyApprovedLabels(config, item, () => (deps.loadAdapter ?? loadAdapter)(config));
    await applyAcceptedOnDispatch(
      config,
      item.event,
      () => (deps.loadAdapter ?? loadAdapter)(config),
      dispatchResults,
    );
  }

  const updated = await resolveItem(config, id, {
    action: 'overridden',
    resolved_action_class: actionClass,
    dispatch_results: dispatchResults,
  });
  out(`Overridden: ${updated.id} (action_class=${updated.resolved_action})`);
  if (NOT_CARRIED_OUT_BY_OVERRIDE.has(actionClass)) {
    const { repo = '<owner/repo>', number = '<number>' } = item?.event ?? {};
    const answer = actionClass === 'respond'
      ? `; to answer, use: clagentic-triage reply ${repo} ${number} --body-file <file>`
      : '';
    out(`override only records the decision: nothing was posted, closed or approved${answer}`);
  }
}

async function cmdReject(args, flags) {
  const id = args[0];
  if (!id) {
    err('Usage: clagentic-triage reject <id> [--config <path>]');
    process.exit(1);
  }

  const config = await getConfig(flags);
  const updated = await resolveItem(config, id, { action: 'rejected' });
  out(`Rejected: ${updated.id}`);
}

/**
 * Tell the issues of one named release, by the same path the sweep takes, also
 * for a release the sweep counts as done. The lifecycle record is not touched.
 */
async function cmdReleaseNotice(args, flags, deps = {}) {
  const [repo, tag] = args;
  // A mistyped --dry-run must not post.
  const unknown = [...flags.keys()].filter((f) => !['config', 'env-file', 'dry-run'].includes(f));
  if (!repo || !tag || args.length > 2 || unknown.length > 0) {
    err('Usage: clagentic-triage release-notice <owner/repo> <tag> [--dry-run] [--config <path>]');
    process.exit(1);
    return;
  }

  const config = await getConfig(flags);
  const adapter = await (deps.loadAdapter ?? loadAdapter)(config);
  if (!adapter.is_repo_in_watch_scope(config, repo)) {
    err(`clagentic-triage release-notice: ${repo} is not a watched repository`);
    process.exit(1);
    return;
  }
  const release = await adapter.get_release_by_tag(config, repo, tag);
  if (!release) {
    err(`clagentic-triage release-notice: no published release ${tag} in ${repo}`);
    process.exit(1);
    return;
  }

  const dryRun = flags.has('dry-run');
  const { previous_tag, issues } = await tellReleaseIssues(config, adapter, release, { dryRun });
  if (previous_tag === null) {
    return;
  }
  const kind = release.metadata.prerelease ? 'prerelease' : 'stable release';
  out(`${repo} ${tag} (${kind}, since ${previous_tag}): ${issues.length} issue(s)${dryRun ? ', dry run' : ''}`);
  for (const issue of issues) {
    out(`${issue.repo}#${issue.number}: ${issue.action}${issue.error ? `: ${issue.error}` : ''}`);
    if (issue.body !== null) {
      out(issue.body);
    }
  }
  if (issues.some((issue) => issue.failed)) {
    process.exit(1);
  }
}

/**
 * Post a text on an issue as triage and take its waiting entries off the list.
 */
async function cmdReply(args, flags, deps = {}) {
  const [repo, number] = args;
  const bodyFile = flags.get('body-file');
  // A mistyped --dry-run must not post.
  const unknown = [...flags.keys()].filter((f) => !['config', 'env-file', 'dry-run', 'body-file'].includes(f));
  if (!repo || !number || args.length > 2 || typeof bodyFile !== 'string' || unknown.length > 0) {
    err('Usage: clagentic-triage reply <owner/repo> <number> --body-file <file> [--dry-run] [--config <path>]');
    process.exit(1);
    return;
  }

  const config = await getConfig(flags);
  const adapter = await (deps.loadAdapter ?? loadAdapter)(config);
  const result = await replyToIssue(config, adapter, {
    repo,
    number,
    readText: () => _readBody(bodyFile, deps.stdin ?? process.stdin),
    dryRun: flags.has('dry-run'),
  });
  for (const line of result.lines) {
    (result.ok ? out : err)(line);
  }
  if (!result.ok) {
    process.exit(1);
  }
}

/** The text of --body-file; '-' is standard input. */
async function _readBody(path, stdin) {
  if (path !== '-') {
    return readFile(path, 'utf8');
  }
  const chunks = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function cmdHelp() {
  out(`clagentic-triage - LLM-powered triage agent

Usage:
  clagentic-triage watch [--config <path>] [--interval <seconds>]
    Start the poll loop. Ctrl-C to stop.

  clagentic-triage run [--config <path>]
    Single poll pass. Exits 0 on success, 1 on error.

  clagentic-triage review [--config <path>] [--status pending|approved|rejected|overridden|answered]
                          [--older-than <duration>] [--json]
    List pending queue items (default: pending). --older-than keeps those that
    have waited at least that long (a whole number with m, h or d). --json prints
    one JSON object, oldest first, with whether each issue is still open.

  clagentic-triage reply <owner/repo> <number> --body-file <file> [--dry-run] [--config <path>]
    Post the file's text, unchanged, on an issue of a watched repository and take
    its waiting entries off the list. --body-file - reads standard input. A text
    already posted is not posted again; no label is changed and nothing is
    closed. --dry-run writes nothing and prints what would be done.

  clagentic-triage approve <id> [--config <path>]
    Approve a pending item. Rejects if any of its action classes are invalid
    for the item's event type (e.g. 'approve' on an issue) before taking any
    action — see docs/ACTION_CLASSES.md. Then applies the assessment's
    suggested labels (not gated by auto_label); a label failure warns only.

  clagentic-triage override <id> --action <class> [--config <path>]
    Record a decision other than the suggested action; also applies the suggested
    labels as approve does. Only dispatch is executed: respond, close,
    request_changes and approve post, close and approve nothing (answer with reply).
    <class>: respond, close, request_changes, dispatch, escalate, approve
    Valid classes for issues: ${validClassesForType('issue').join(', ')}
    Valid classes for PRs:    ${validClassesForType('pr').join(', ')}
    ('approve' and 'request_changes' are PR-only — see docs/ACTION_CLASSES.md)

  clagentic-triage reject <id> [--config <path>]
    Reject a pending item.

  clagentic-triage retriage <id> [--config <path>]
    Assess the item's issue or PR again with its current comments folded in
    and queue (or dispatch) the fresh verdict, which records this item's id.
    A pending item is marked superseded; an approved, rejected, overridden or
    superseded item is left unchanged. When the model call fails nothing
    changes and the command exits 1.

  clagentic-triage label <id> [--config <path>]
    Apply the item's stored suggested labels (trusted-axis filter and
    single-status rule as for approve), for an item in any status. Runs no
    action class and does not change the item.

  clagentic-triage release-notice <owner/repo> <tag> [--dry-run] [--config <path>]
    Tell the issues closed by the pull requests in one published release of a
    watched repository: comment, and label in-beta for a prerelease or
    released and close for a stable one. Nothing already posted is posted again.
    An issue's waiting entries older than its notice are taken off the list,
    unless a person has written since. --dry-run writes nothing and
    prints each issue, the action and the whole text. Exits 1 when the release
    or repository is not found or an issue failed.

  clagentic-triage state <owner/repo> <number> [--config <path>]
    Report an issue's current lifecycle state, derived live from its
    status/* GitHub label (not a local store).

  clagentic-triage help
    Print this usage message.

Global flags:
  --env-file <path>   Load KEY=VALUE lines from <path> into the environment before
                      config loads, for any subcommand. Variables already set are
                      not overwritten. A missing or unreadable file exits non-zero.
                      Same as setting CLAGENTIC_TRIAGE_ENV_FILE. No default path.

Environment:
  CLAGENTIC_TRIAGE_ENV_FILE            Env file to load (same as --env-file; the flag wins)
  CLAGENTIC_TRIAGE_GITHUB_TOKEN        GitHub personal access token
  CLAGENTIC_TRIAGE_ADAPTER             Source adapter (github, gitlab, forgejo)
  CLAGENTIC_TRIAGE_ORG                 GitHub org to watch
  CLAGENTIC_TRIAGE_REPOS               Comma-separated repo list (default: *)
  CLAGENTIC_TRIAGE_MODEL               LLM model name
  CLAGENTIC_TRIAGE_RUNNER              LLM runner (claude-cli, anthropic-api, openai-compatible, clagentic-router)
  CLAGENTIC_TRIAGE_WEBHOOK_SECRET      Webhook HMAC secret (required when webhooks.enabled)
  CLAGENTIC_TRIAGE_WEBHOOK_PORT        Webhook server port (default: 8742)
  CLAGENTIC_TRIAGE_STATUS_HOOK_SECRET  Status-callback HMAC secret (required when status_hooks.enabled)
  CLAGENTIC_TRIAGE_STATUS_HOOK_PORT    Status-callback server port (default: 8743)
  CLAGENTIC_TRIAGE_RELEASE_COMMENT_TEMPLATE  Release-notice comment template (default: "Shipped in {version}: {task_url}")
  CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD  Float 0-1 (default: 0.7)

Config file: ~/.config/clagentic/triage/config.json or triage.config.json in cwd
`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Resolve the env file for this invocation: --env-file wins over
 * CLAGENTIC_TRIAGE_ENV_FILE. No default path is ever read implicitly.
 *
 * @param {Map<string,string|boolean>} flags
 * @returns {string|null}
 */
function resolveEnvFilePath(flags) {
  const flag = flags.get('env-file');
  if (flag === true) {
    throw new EnvFileError('--env-file requires a path');
  }
  if (typeof flag === 'string') {
    return flag;
  }
  const fromEnv = process.env.CLAGENTIC_TRIAGE_ENV_FILE;
  return fromEnv ? fromEnv : null;
}

/**
 * CLI entry. Exported with an injectable adapter loader so the approve/override
 * paths can be driven through the real argument parser in tests.
 *
 * @param {string[]} [argvIn]
 * @param {{ loadAdapter?: (config: object) => Promise<object>, stdin?: AsyncIterable<Buffer|string> }} [deps]
 */
export async function main(argvIn = process.argv, deps = {}) {
  const { command, args, flags } = parseArgv(argvIn);

  try {
    // Before any config load, so every subcommand sees the file's variables.
    const envFilePath = resolveEnvFilePath(flags);
    if (envFilePath !== null) {
      loadEnvFile(envFilePath);
    }

    switch (command) {
      case 'watch':
        await cmdWatch(flags, deps);
        break;

      case 'run':
        await cmdRun(flags);
        break;

      case 'review':
        await cmdReview(flags, deps);
        break;

      case 'approve':
        await cmdApprove(args, flags, deps);
        break;

      case 'override':
        await cmdOverride(args, flags, deps);
        break;

      case 'reject':
        await cmdReject(args, flags);
        break;

      case 'retriage':
        await cmdRetriage(args, flags, deps);
        break;

      case 'reply':
        await cmdReply(args, flags, deps);
        break;

      case 'label':
        await cmdLabel(args, flags, deps);
        break;

      case 'release-notice':
        await cmdReleaseNotice(args, flags, deps);
        break;

      case 'state':
        await cmdState(args, flags);
        break;

      case 'help':
      default:
        cmdHelp();
        break;
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      err(`[clagentic-triage] config error: ${e.message}`);
    } else if (e instanceof EnvFileError) {
      err(`[clagentic-triage] env file error: ${e.message}`);
    } else if (e instanceof QueueError) {
      err(`[clagentic-triage] queue error: ${e.message} (${e.code})`);
    } else {
      err(`[clagentic-triage] error: ${e.message}`);
    }
    process.exit(1);
  }
}

// Run only when invoked directly as the CLI entry point — not when imported
// (e.g. by tests that exercise loadAdapter). argv[1] is the executed script.
if (argv[1] && fileURLToPath(import.meta.url) === argv[1]) {
  main();
}
