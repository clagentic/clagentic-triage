/**
 * Config loader for clagentic:triage.
 *
 * Load order (highest priority first):
 *   1. Environment variables (CLAGENTIC_TRIAGE_* prefix)
 *   2. triage.config.json in cwd
 *   3. ~/.config/clagentic/triage/config.json
 *
 * CLAGENTIC_TRIAGE_GITHUB_TOKEN is never stored in the returned config object.
 * Access it via config.github_token() which reads the env var at call time.
 */

import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

import { DEFAULT_PRERELEASE_TEMPLATE, DEFAULT_RELEASE_TEMPLATE } from '../release_notify.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const VALID_ADAPTERS = ['github', 'gitlab', 'forgejo'];
const VALID_RUNNERS = ['claude-cli', 'anthropic-api', 'openai-compatible', 'clagentic-router'];

// Dispatcher bundled names must be a simple lowercase token — no traversal chars.
const DISPATCHER_BUNDLED_NAME_RE = /^[a-z][a-z0-9-]*$/;
const VALID_AUTO_APPROVE_CLASSES = [
  'approve',
  'respond',
  'request_changes',
  'close',
  'dispatch',
  'escalate',
];

// DD-008: known GitHub author_association values. watch_associations entries
// are validated against this enum.
const VALID_ASSOCIATIONS = [
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'NONE',
  'MANNEQUIN',
];

// DD-008: the default "external contributor" association set. Events whose
// author_association is in this set pass the association check by default;
// internal associations (OWNER/MEMBER/COLLABORATOR) are filtered out.
const DEFAULT_WATCH_ASSOCIATIONS = [
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'NONE',
  'MANNEQUIN',
];

/**
 * The default config. All fields must be present here so callers
 * can rely on structural completeness without null-checking every path.
 */
function defaults() {
  return {
    source: {
      adapter: 'github',
      org: null,
      repos: ['*'],
      poll_interval_seconds: 60,
      allow_bot_logins: [],
      // DD-008: actor-association filter. Default = external contributors only.
      watch_associations: DEFAULT_WATCH_ASSOCIATIONS.slice(),
      ignore_logins: [],   // always skipped, regardless of association (deny)
      watch_logins: [],    // always processed, regardless of association (allow)
      // Safety valve: max events passed downstream per author per poll call.
      // 0 or null disables the cap. This is stateless — counts reset each call.
      max_events_per_author_per_poll: 20,
      // Post-filter cap: max events accumulated per repo per poll after all
      // filters are applied. Bounds total pages fetched without starving
      // legitimate contributors behind a high-volume author. 0 or null disables.
      max_events_per_repo_per_poll: 200,
      // GitHub App credentials (alternative to PAT). When github_app_id is set,
      // the adapter mints an installation token instead of using the PAT.
      github_app_id: null,
      // Name of the env var that holds the PEM (not the PEM itself). Default:
      // CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY. The PEM is read at mint time.
      github_app_private_key_env: 'CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY',
      // Path to a file containing the PEM (alternative to the inline env var —
      // the natural shape for secret managers, Docker secrets, k8s mounts, and
      // systemd LoadCredential). Also settable via
      // CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE. Precedence in
      // src/adapters/github.js: inline env var wins, else this file path, else
      // an actionable error naming both. Never stored beyond the path itself —
      // the PEM contents are read at mint time, not stored on config.
      github_app_private_key_path: null,
      github_app_installation_id: null,
    },
    intent_file: '.github/triage-intent.yml',
    intent_file_fallback: '.github/TRIAGE_INTENT.md',
    model: 'clagentic:router',
    model_fallback: 'claude-sonnet-4-5',
    runner: 'claude-cli',          // CLAGENTIC_TRIAGE_RUNNER — which backend to use for LLM calls
    runner_url: null,              // CLAGENTIC_TRIAGE_RUNNER_URL — base URL for openai-compatible / clagentic-router
    runner_api_key_env: null,      // name of the env var holding the API key (never the key itself)
    confidence_threshold: 0.7,
    // Fallback comment body for an accepted issue that is dispatched without a
    // respond body (see the pairing guard in src/assessor.js). null or ''
    // disables the fallback. CLAGENTIC_TRIAGE_ACKNOWLEDGMENT_BODY overrides it.
    acknowledgment_body:
      'Thanks for the report. This has been accepted and is now tracked. ' +
      'Progress will be posted on this thread.',
    auto_approve: [],
    allow_auto_pr_approval: false,  // RT-002: explicit opt-in required before approve class works
    allow_overprivileged_token: false,  // explicit acknowledgement that a broad-scope PAT is intentional
    pending_queue: '.triage/pending.jsonl',
    // What the lifecycle sweep has already done (src/lifecycle_state.js). null or
    // '' keeps that record in memory only.
    lifecycle_state: '.triage/lifecycle-state.json',
    // Cross-process queue write lock (see src/queue.js): how long a writer waits
    // before throwing lock_timeout, and the age after which a lock is stale.
    queue_lock_timeout_ms: 10000,
    queue_lock_stale_ms: 60000,
    dispatchers: [],
    hooks: [],
    webhooks: {
      enabled: false,
      port: 8742,
      secret: '',
      bind: '127.0.0.1',
      path: '/webhook',
      // Sliding window duration for the per-author event cap (seconds).
      rate_limit_window_seconds: 60,
      // Global cap: maximum events processed across all authors per minute.
      // A per-minute bucket reset is used (not a full sliding window).
      max_events_per_minute: 300,
    },
    // T3 (lr-f848): generic inbound "task shipped" callback channel. Distinct
    // secret from webhooks.secret — this is a different trust boundary (any
    // configured backend, not GitHub) — see src/status_hook.js.
    status_hooks: {
      enabled: false,
      port: 8743,
      secret: '',
      bind: '127.0.0.1',
      path: '/status-hook',
    },
    // The release notice (src/release_notify.js). comment_template answers the
    // status hook; the other two are what the issues of a release are told.
    release_notify: {
      comment_template: 'Shipped in {version}: {task_url}',
      prerelease_template: DEFAULT_PRERELEASE_TEMPLATE,
      release_template: DEFAULT_RELEASE_TEMPLATE,
    },
    notifications: {
      webhooks: [],
    },
    pre_filter: {
      enabled: false,
      runner: null,
      model: null,
      timeout_ms: null,
      confidence_threshold: null,
    },
    // DD-012: namespaced label vocabulary. status_namespace/status_values form
    // the single lifecycle-state axis; not_planned_values are terminal closure
    // labels orthogonal to status; axes are independent, non-state label
    // namespaces (kind/priority/area by default, extensible). All fields are
    // config-driven — see src/labels.js, which treats an absent `labels` block
    // as "use these same built-in defaults".
    labels: {
      status_namespace: 'status',
      status_values: [
        'needs-triage',
        'accepted',
        'needs-info',
        'blocked',
        'in-progress',
        'in-review',
        'awaiting-release',
        'in-beta',
        'released',
      ],
      not_planned_values: ['wontfix', 'duplicate', 'invalid'],
      axes: {
        kind: ['bug', 'feature', 'chore', 'docs', 'question'],
        priority: ['p0', 'p1', 'p2', 'p3'],
        area: [],
      },
    },
    // T10 (lr-9e35): per-axis trust for intake kind/priority/area suggestions.
    // HITL by default (empty list, DD-001 posture) — an axis is only
    // auto-applied once the operator explicitly lists it here, independent of
    // config.auto_label/auto_approve (those gate action classes and the
    // status axis; this gates the orthogonal kind/priority/area axes only).
    // See src/pipeline.js's _filterTrustedAxisLabels.
    label_auto_approve: [],
    // T10 (lr-9e35): needs-info idle auto-close, modeled on actions/stale's
    // defaults (60 days idle before a warning comment, 7 more days before
    // close). See src/stale.js.
    stale: {
      enabled: false,
      needs_info_days: 60,
      close_after_days: 7,
      exempt_labels: [],
      stale_comment_template:
        'This issue has had no activity for {days} days while marked needs-info. ' +
        'It will be closed in {close_after_days} days if no update is provided.',
      close_comment_template:
        'Closing due to inactivity — no update was provided after the needs-info notice.',
    },
  };
}

/**
 * Deep-merge src into dst. Arrays are replaced, not concatenated.
 * Returns a new object; does not mutate either argument.
 */
function deepMerge(dst, src) {
  const out = Object.assign({}, dst);
  for (const key of Object.keys(src)) {
    const sv = src[key];
    const dv = dst[key];
    if (
      sv !== null &&
      typeof sv === 'object' &&
      !Array.isArray(sv) &&
      dv !== null &&
      typeof dv === 'object' &&
      !Array.isArray(dv)
    ) {
      out[key] = deepMerge(dv, sv);
    } else {
      out[key] = sv;
    }
  }
  return out;
}

/**
 * Attempt to read and parse a JSON file. Returns parsed object or null if
 * the file does not exist. Throws on parse errors.
 */
async function tryReadJson(filePath) {
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = await readFile(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`Failed to parse config file ${filePath}: ${err.message}`);
  }
}

/**
 * Split a comma-separated env var value into a trimmed, non-empty array.
 */
function splitCsv(value) {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Parse a boolean env var value. Strict by design: only 'true'/'false'
 * (case-insensitive, trimmed) are accepted. This is released software —
 * an operator typo (e.g. a stray truthy string) must fail loud rather than
 * silently enabling a feature gate.
 *
 * @param {string} varName - Env var name, used in the error message only.
 * @param {string} value   - Raw env var value.
 * @returns {boolean}
 */
function parseBoolEnv(varName, value) {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  throw new ConfigError(
    `${varName} must be "true" or "false" (case-insensitive), got: ${value}`,
  );
}

/**
 * Build a partial config object from CLAGENTIC_TRIAGE_* environment variables.
 * Only fields that are present in the env are included — absent vars do not
 * override file config with undefined values.
 */
function configFromEnv(env) {
  const out = {};

  if (env.CLAGENTIC_TRIAGE_ADAPTER !== undefined) {
    out.source = out.source || {};
    out.source.adapter = env.CLAGENTIC_TRIAGE_ADAPTER;
  }

  if (env.CLAGENTIC_TRIAGE_ORG !== undefined) {
    out.source = out.source || {};
    out.source.org = env.CLAGENTIC_TRIAGE_ORG;
  }

  if (env.CLAGENTIC_TRIAGE_REPOS !== undefined) {
    out.source = out.source || {};
    out.source.repos = splitCsv(env.CLAGENTIC_TRIAGE_REPOS);
  }

  // An empty value is treated as "unset" rather than "watch no associations".
  // Clearing the external-only default via an empty env var would silently
  // filter out every actor except those in watch_logins — a footgun. Operators
  // who genuinely want association-based triage disabled set watch_logins.
  if (env.CLAGENTIC_TRIAGE_WATCH_ASSOCIATIONS) {
    const parsed = splitCsv(env.CLAGENTIC_TRIAGE_WATCH_ASSOCIATIONS);
    if (parsed.length > 0) {
      out.source = out.source || {};
      out.source.watch_associations = parsed;
    }
  }

  if (env.CLAGENTIC_TRIAGE_IGNORE_LOGINS !== undefined) {
    out.source = out.source || {};
    out.source.ignore_logins = splitCsv(env.CLAGENTIC_TRIAGE_IGNORE_LOGINS);
  }

  if (env.CLAGENTIC_TRIAGE_WATCH_LOGINS !== undefined) {
    out.source = out.source || {};
    out.source.watch_logins = splitCsv(env.CLAGENTIC_TRIAGE_WATCH_LOGINS);
  }

  if (env.CLAGENTIC_TRIAGE_GITHUB_APP_ID !== undefined) {
    out.source = out.source || {};
    out.source.github_app_id = env.CLAGENTIC_TRIAGE_GITHUB_APP_ID;
  }

  // CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY is intentionally NOT mapped here.
  // The key name convention stores only the env var name on config; the PEM is
  // read from process.env at mint time and never stored on the config object.
  // Operators who want to use a non-default env var name set
  // github_app_private_key_env in the config file.

  // CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE mirrors that convention: the
  // adapter reads the PEM from this path at mint time (src/adapters/github.js
  // _resolve_private_key_pem), so it is safe to store the path itself on
  // config — unlike the PEM contents, a file path is not a secret.
  if (env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE !== undefined) {
    out.source = out.source || {};
    out.source.github_app_private_key_path = env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE;
  }

  if (env.CLAGENTIC_TRIAGE_GITHUB_APP_INSTALLATION_ID !== undefined) {
    out.source = out.source || {};
    out.source.github_app_installation_id = env.CLAGENTIC_TRIAGE_GITHUB_APP_INSTALLATION_ID;
  }

  if (env.CLAGENTIC_TRIAGE_MODEL !== undefined) {
    out.model = env.CLAGENTIC_TRIAGE_MODEL;
  }

  if (env.CLAGENTIC_TRIAGE_RUNNER !== undefined) {
    out.runner = env.CLAGENTIC_TRIAGE_RUNNER;
  }

  if (env.CLAGENTIC_TRIAGE_RUNNER_URL !== undefined) {
    out.runner_url = env.CLAGENTIC_TRIAGE_RUNNER_URL;
  }

  if (env.CLAGENTIC_TRIAGE_RUNNER_API_KEY_ENV !== undefined) {
    out.runner_api_key_env = env.CLAGENTIC_TRIAGE_RUNNER_API_KEY_ENV;
  }

  if (env.CLAGENTIC_TRIAGE_AUTO_APPROVE !== undefined) {
    out.auto_approve = splitCsv(env.CLAGENTIC_TRIAGE_AUTO_APPROVE);
  }

  if (env.CLAGENTIC_TRIAGE_WEBHOOK_SECRET !== undefined) {
    out.webhooks = out.webhooks || {};
    out.webhooks.secret = env.CLAGENTIC_TRIAGE_WEBHOOK_SECRET;
  }

  if (env.CLAGENTIC_TRIAGE_WEBHOOK_PORT !== undefined) {
    const parsed = parseInt(env.CLAGENTIC_TRIAGE_WEBHOOK_PORT, 10);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_WEBHOOK_PORT must be an integer, got: ${env.CLAGENTIC_TRIAGE_WEBHOOK_PORT}`,
      );
    }
    out.webhooks = out.webhooks || {};
    out.webhooks.port = parsed;
  }

  if (env.CLAGENTIC_TRIAGE_STATUS_HOOK_SECRET !== undefined) {
    out.status_hooks = out.status_hooks || {};
    out.status_hooks.secret = env.CLAGENTIC_TRIAGE_STATUS_HOOK_SECRET;
  }

  if (env.CLAGENTIC_TRIAGE_STATUS_HOOK_PORT !== undefined) {
    const parsed = parseInt(env.CLAGENTIC_TRIAGE_STATUS_HOOK_PORT, 10);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_STATUS_HOOK_PORT must be an integer, got: ${env.CLAGENTIC_TRIAGE_STATUS_HOOK_PORT}`,
      );
    }
    out.status_hooks = out.status_hooks || {};
    out.status_hooks.port = parsed;
  }

  if (env.CLAGENTIC_TRIAGE_RELEASE_COMMENT_TEMPLATE !== undefined) {
    out.release_notify = out.release_notify || {};
    out.release_notify.comment_template = env.CLAGENTIC_TRIAGE_RELEASE_COMMENT_TEMPLATE;
  }

  if (env.CLAGENTIC_TRIAGE_LABELS_STATUS_NAMESPACE !== undefined) {
    out.labels = out.labels || {};
    out.labels.status_namespace = env.CLAGENTIC_TRIAGE_LABELS_STATUS_NAMESPACE;
  }

  if (env.CLAGENTIC_TRIAGE_LABELS_STATUS_VALUES !== undefined) {
    out.labels = out.labels || {};
    out.labels.status_values = splitCsv(env.CLAGENTIC_TRIAGE_LABELS_STATUS_VALUES);
  }

  if (env.CLAGENTIC_TRIAGE_LABELS_NOT_PLANNED_VALUES !== undefined) {
    out.labels = out.labels || {};
    out.labels.not_planned_values = splitCsv(env.CLAGENTIC_TRIAGE_LABELS_NOT_PLANNED_VALUES);
  }

  if (env.CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD !== undefined) {
    const parsed = parseFloat(env.CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD must be a number, got: ${env.CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD}`,
      );
    }
    out.confidence_threshold = parsed;
  }

  for (const [envName, key] of [
    ['CLAGENTIC_TRIAGE_QUEUE_LOCK_TIMEOUT_MS', 'queue_lock_timeout_ms'],
    ['CLAGENTIC_TRIAGE_QUEUE_LOCK_STALE_MS', 'queue_lock_stale_ms'],
  ]) {
    if (env[envName] !== undefined) {
      const parsed = parseInt(env[envName], 10);
      if (isNaN(parsed)) {
        throw new ConfigError(`${envName} must be an integer, got: ${env[envName]}`);
      }
      out[key] = parsed;
    }
  }

  if (env.CLAGENTIC_TRIAGE_ACKNOWLEDGMENT_BODY !== undefined) {
    out.acknowledgment_body = env.CLAGENTIC_TRIAGE_ACKNOWLEDGMENT_BODY;
  }

  if (env.CLAGENTIC_TRIAGE_PRE_FILTER_ENABLED !== undefined) {
    out.pre_filter = out.pre_filter || {};
    out.pre_filter.enabled = parseBoolEnv(
      'CLAGENTIC_TRIAGE_PRE_FILTER_ENABLED',
      env.CLAGENTIC_TRIAGE_PRE_FILTER_ENABLED,
    );
  }

  if (env.CLAGENTIC_TRIAGE_PRE_FILTER_RUNNER !== undefined) {
    out.pre_filter = out.pre_filter || {};
    out.pre_filter.runner = env.CLAGENTIC_TRIAGE_PRE_FILTER_RUNNER;
  }

  if (env.CLAGENTIC_TRIAGE_PRE_FILTER_MODEL !== undefined) {
    out.pre_filter = out.pre_filter || {};
    out.pre_filter.model = env.CLAGENTIC_TRIAGE_PRE_FILTER_MODEL;
  }

  if (env.CLAGENTIC_TRIAGE_PRE_FILTER_TIMEOUT_MS !== undefined) {
    const parsed = parseInt(env.CLAGENTIC_TRIAGE_PRE_FILTER_TIMEOUT_MS, 10);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_PRE_FILTER_TIMEOUT_MS must be an integer, got: ${env.CLAGENTIC_TRIAGE_PRE_FILTER_TIMEOUT_MS}`,
      );
    }
    out.pre_filter = out.pre_filter || {};
    out.pre_filter.timeout_ms = parsed;
  }

  if (env.CLAGENTIC_TRIAGE_PRE_FILTER_CONFIDENCE_THRESHOLD !== undefined) {
    const parsed = parseFloat(env.CLAGENTIC_TRIAGE_PRE_FILTER_CONFIDENCE_THRESHOLD);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_PRE_FILTER_CONFIDENCE_THRESHOLD must be a number, got: ${env.CLAGENTIC_TRIAGE_PRE_FILTER_CONFIDENCE_THRESHOLD}`,
      );
    }
    out.pre_filter = out.pre_filter || {};
    out.pre_filter.confidence_threshold = parsed;
  }

  // T10 (lr-9e35): needs-info idle auto-close.
  if (env.CLAGENTIC_TRIAGE_STALE_ENABLED !== undefined) {
    out.stale = out.stale || {};
    out.stale.enabled = parseBoolEnv('CLAGENTIC_TRIAGE_STALE_ENABLED', env.CLAGENTIC_TRIAGE_STALE_ENABLED);
  }

  if (env.CLAGENTIC_TRIAGE_STALE_NEEDS_INFO_DAYS !== undefined) {
    const parsed = parseInt(env.CLAGENTIC_TRIAGE_STALE_NEEDS_INFO_DAYS, 10);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_STALE_NEEDS_INFO_DAYS must be an integer, got: ${env.CLAGENTIC_TRIAGE_STALE_NEEDS_INFO_DAYS}`,
      );
    }
    out.stale = out.stale || {};
    out.stale.needs_info_days = parsed;
  }

  if (env.CLAGENTIC_TRIAGE_STALE_CLOSE_AFTER_DAYS !== undefined) {
    const parsed = parseInt(env.CLAGENTIC_TRIAGE_STALE_CLOSE_AFTER_DAYS, 10);
    if (isNaN(parsed)) {
      throw new ConfigError(
        `CLAGENTIC_TRIAGE_STALE_CLOSE_AFTER_DAYS must be an integer, got: ${env.CLAGENTIC_TRIAGE_STALE_CLOSE_AFTER_DAYS}`,
      );
    }
    out.stale = out.stale || {};
    out.stale.close_after_days = parsed;
  }

  if (env.CLAGENTIC_TRIAGE_STALE_EXEMPT_LABELS !== undefined) {
    out.stale = out.stale || {};
    out.stale.exempt_labels = splitCsv(env.CLAGENTIC_TRIAGE_STALE_EXEMPT_LABELS);
  }

  if (env.CLAGENTIC_TRIAGE_LABEL_AUTO_APPROVE !== undefined) {
    out.label_auto_approve = splitCsv(env.CLAGENTIC_TRIAGE_LABEL_AUTO_APPROVE);
  }

  return out;
}

/**
 * Validate a fully merged config object. Throws ConfigError on any violation.
 */
function validate(cfg) {
  if (!VALID_ADAPTERS.includes(cfg.source.adapter)) {
    throw new ConfigError(
      `source.adapter must be one of: ${VALID_ADAPTERS.join(', ')}. Got: ${cfg.source.adapter}`,
    );
  }

  if (!VALID_RUNNERS.includes(cfg.runner)) {
    throw new ConfigError(
      `runner must be one of: ${VALID_RUNNERS.join(', ')}. Got: ${cfg.runner}`,
    );
  }

  if (
    typeof cfg.confidence_threshold !== 'number' ||
    cfg.confidence_threshold < 0 ||
    cfg.confidence_threshold > 1
  ) {
    throw new ConfigError(
      `confidence_threshold must be a number between 0 and 1. Got: ${cfg.confidence_threshold}`,
    );
  }

  for (const key of ['queue_lock_timeout_ms', 'queue_lock_stale_ms']) {
    if (!Number.isInteger(cfg[key]) || cfg[key] <= 0) {
      throw new ConfigError(`${key} must be a positive integer. Got: ${cfg[key]}`);
    }
  }

  // A waiter must outlast the timeout before it may judge a live owner's lock
  // stale, otherwise it could break a lock whose owner is still working.
  if (cfg.queue_lock_stale_ms <= cfg.queue_lock_timeout_ms) {
    throw new ConfigError(
      `queue_lock_stale_ms (${cfg.queue_lock_stale_ms}) must be greater than queue_lock_timeout_ms (${cfg.queue_lock_timeout_ms}).`,
    );
  }

  for (const action of cfg.auto_approve) {
    if (!VALID_AUTO_APPROVE_CLASSES.includes(action)) {
      throw new ConfigError(
        `auto_approve contains invalid action class "${action}". Valid classes: ${VALID_AUTO_APPROVE_CLASSES.join(', ')}`,
      );
    }
  }

  // RT-002: auto-approving the 'approve' action class means the LLM can
  // autonomously approve PRs on live repos. This requires an explicit opt-in
  // acknowledgment key to prevent accidental enablement.
  if (cfg.auto_approve.includes('approve') && !cfg.allow_auto_pr_approval) {
    throw new ConfigError(
      'auto_approve includes "approve" (autonomous PR approval) but allow_auto_pr_approval is not set to true. ' +
      'Set allow_auto_pr_approval: true in your config to confirm this is intentional. ' +
      'See docs/DESIGN-DECISIONS.md DD-002 for the security implications.',
    );
  }

  // DD-008: validate actor-association config. watch_associations entries must
  // be known GitHub author_association values; ignore_logins / watch_logins are
  // free-form login arrays and are not enumerated.
  for (const assoc of cfg.source.watch_associations ?? []) {
    if (!VALID_ASSOCIATIONS.includes(assoc)) {
      throw new ConfigError(
        `source.watch_associations contains invalid association "${assoc}". ` +
        `Valid values: ${VALID_ASSOCIATIONS.join(', ')}`,
      );
    }
  }

  const port = cfg.webhooks.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(
      `webhooks.port must be an integer between 1 and 65535. Got: ${port}`,
    );
  }

  // RT-004: webhook server must not start without a secret when enabled.
  if (cfg.webhooks.enabled && !cfg.webhooks.secret) {
    throw new ConfigError(
      'webhooks.enabled is true but webhooks.secret is empty. ' +
      'Set CLAGENTIC_TRIAGE_WEBHOOK_SECRET or webhooks.secret in your config. ' +
      'An unauthenticated webhook server is refused.',
    );
  }

  // T3 (lr-f848) / RT-004 parity: the inbound status-callback channel is the
  // same class of risk as the GitHub webhook — an unauthenticated "mark this
  // task shipped" endpoint is a spam/abuse vector, so it must not start
  // without a secret when enabled.
  if (cfg.status_hooks?.enabled && !cfg.status_hooks?.secret) {
    throw new ConfigError(
      'status_hooks.enabled is true but status_hooks.secret is empty. ' +
      'Set CLAGENTIC_TRIAGE_STATUS_HOOK_SECRET or status_hooks.secret in your config. ' +
      'An unauthenticated status-hook server is refused.',
    );
  }

  if (cfg.status_hooks !== undefined && cfg.status_hooks !== null) {
    const shPort = cfg.status_hooks.port;
    if (!Number.isInteger(shPort) || shPort < 1 || shPort > 65535) {
      throw new ConfigError(
        `status_hooks.port must be an integer between 1 and 65535. Got: ${shPort}`,
      );
    }
  }

  // Validate shape of each dispatchers entry. The dispatcher loader does
  // resolution and module import at runtime; we only check structural
  // correctness here so operators get early, clear feedback on bad config.
  if (Array.isArray(cfg.dispatchers)) {
    for (let i = 0; i < cfg.dispatchers.length; i++) {
      const entry = cfg.dispatchers[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ConfigError(
          `dispatchers[${i}] must be an object. Got: ${JSON.stringify(entry)}`,
        );
      }
      const hasName = 'name' in entry;
      const hasModule = 'module' in entry;
      if (!hasName && !hasModule) {
        throw new ConfigError(
          `dispatchers[${i}] must have either a "name" or a "module" field.`,
        );
      }
      if (hasName) {
        if (typeof entry.name !== 'string' || !DISPATCHER_BUNDLED_NAME_RE.test(entry.name)) {
          throw new ConfigError(
            `dispatchers[${i}].name must be a string matching /^[a-z][a-z0-9-]*$/. Got: ${JSON.stringify(entry.name)}`,
          );
        }
      }
      if (hasModule && (typeof entry.module !== 'string' || entry.module.trim().length === 0)) {
        throw new ConfigError(
          `dispatchers[${i}].module must be a non-empty string. Got: ${JSON.stringify(entry.module)}`,
        );
      }
    }
  }

  // Validate pre_filter block if present.
  if (cfg.pre_filter !== undefined && cfg.pre_filter !== null) {
    const pf = cfg.pre_filter;

    if (typeof pf.enabled !== 'boolean') {
      throw new ConfigError(
        `pre_filter.enabled must be a boolean. Got: ${JSON.stringify(pf.enabled)}`,
      );
    }

    if (pf.runner !== null && pf.runner !== undefined) {
      if (!VALID_RUNNERS.includes(pf.runner)) {
        throw new ConfigError(
          `pre_filter.runner must be one of: ${VALID_RUNNERS.join(', ')}. Got: ${pf.runner}`,
        );
      }
    }

    if (pf.model !== null && pf.model !== undefined && typeof pf.model !== 'string') {
      throw new ConfigError(
        `pre_filter.model must be a string or null. Got: ${JSON.stringify(pf.model)}`,
      );
    }

    if (pf.timeout_ms !== null && pf.timeout_ms !== undefined) {
      if (typeof pf.timeout_ms !== 'number' || pf.timeout_ms <= 0) {
        throw new ConfigError(
          `pre_filter.timeout_ms must be a positive number. Got: ${JSON.stringify(pf.timeout_ms)}`,
        );
      }
    }

    if (pf.confidence_threshold !== null && pf.confidence_threshold !== undefined) {
      if (
        typeof pf.confidence_threshold !== 'number' ||
        pf.confidence_threshold < 0 ||
        pf.confidence_threshold > 1
      ) {
        throw new ConfigError(
          `pre_filter.confidence_threshold must be a number between 0 and 1. Got: ${JSON.stringify(pf.confidence_threshold)}`,
        );
      }
    }
  }

  // DD-012: validate the label vocabulary block. status/* is the single state
  // axis and must stay disjoint from the not-planned closure labels and from
  // every other (orthogonal) axis, or "exactly one status/* at a time" would
  // be ambiguous with a value that also means something else.
  const lbl = cfg.labels;
  if (lbl !== undefined && lbl !== null) {
    if (typeof lbl.status_namespace !== 'string' || lbl.status_namespace.length === 0) {
      throw new ConfigError(
        `labels.status_namespace must be a non-empty string. Got: ${JSON.stringify(lbl.status_namespace)}`,
      );
    }
    if (lbl.status_namespace.includes('/')) {
      throw new ConfigError(
        `labels.status_namespace must not contain "/". Got: ${JSON.stringify(lbl.status_namespace)}`,
      );
    }

    for (const [field, value] of [
      ['status_values', lbl.status_values],
      ['not_planned_values', lbl.not_planned_values],
    ]) {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.length === 0)) {
        throw new ConfigError(`labels.${field} must be an array of non-empty strings. Got: ${JSON.stringify(value)}`);
      }
    }

    if (lbl.axes !== undefined && lbl.axes !== null) {
      if (typeof lbl.axes !== 'object' || Array.isArray(lbl.axes)) {
        throw new ConfigError(`labels.axes must be an object. Got: ${JSON.stringify(lbl.axes)}`);
      }
      for (const [axisName, values] of Object.entries(lbl.axes)) {
        if (axisName === lbl.status_namespace) {
          throw new ConfigError(
            `labels.axes contains "${axisName}", which collides with labels.status_namespace. ` +
            'status/* must remain the single dedicated state axis (DD-012).',
          );
        }
        if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || v.length === 0)) {
          throw new ConfigError(`labels.axes.${axisName} must be an array of non-empty strings. Got: ${JSON.stringify(values)}`);
        }
      }
    }

    const notPlannedSet = new Set(lbl.not_planned_values ?? []);
    const overlap = (lbl.status_values ?? []).filter((v) => notPlannedSet.has(v));
    if (overlap.length > 0) {
      throw new ConfigError(
        `labels.status_values and labels.not_planned_values must be disjoint. Overlapping value(s): ${overlap.join(', ')}`,
      );
    }
  }

  // T10 (lr-9e35): label_auto_approve entries must be known, non-status axes.
  if (!Array.isArray(cfg.label_auto_approve) || cfg.label_auto_approve.some((v) => typeof v !== 'string')) {
    throw new ConfigError(
      `label_auto_approve must be an array of strings. Got: ${JSON.stringify(cfg.label_auto_approve)}`,
    );
  }
  if (lbl !== undefined && lbl !== null) {
    const knownAxes = new Set(Object.keys(lbl.axes ?? {}));
    for (const axis of cfg.label_auto_approve) {
      if (axis === lbl.status_namespace) {
        throw new ConfigError(
          `label_auto_approve contains "${axis}", which is the status namespace — status/* trust is ` +
          'governed by auto_approve/auto_label, not label_auto_approve.',
        );
      }
      if (!knownAxes.has(axis)) {
        throw new ConfigError(
          `label_auto_approve contains unknown axis "${axis}". Known axes: ${[...knownAxes].join(', ') || '(none configured)'}`,
        );
      }
    }
  }

  // T10 (lr-9e35): needs-info idle auto-close thresholds.
  const stale = cfg.stale;
  if (stale !== undefined && stale !== null) {
    if (typeof stale.enabled !== 'boolean') {
      throw new ConfigError(`stale.enabled must be a boolean. Got: ${JSON.stringify(stale.enabled)}`);
    }
    for (const field of ['needs_info_days', 'close_after_days']) {
      const value = stale[field];
      if (!Number.isInteger(value) || value <= 0) {
        throw new ConfigError(`stale.${field} must be a positive integer. Got: ${JSON.stringify(value)}`);
      }
    }
    if (!Array.isArray(stale.exempt_labels) || stale.exempt_labels.some((v) => typeof v !== 'string')) {
      throw new ConfigError(
        `stale.exempt_labels must be an array of strings. Got: ${JSON.stringify(stale.exempt_labels)}`,
      );
    }
  }
}

/**
 * Load, merge, and validate configuration.
 *
 * @param {object} opts
 * @param {string} [opts.cwd]        - Working directory to look for triage.config.json (default: process.cwd())
 * @param {string} [opts.configPath] - Explicit path to a config file (overrides the cwd search)
 * @param {object} [opts._env]       - Environment variable source (default: process.env). Exposed for testing.
 * @returns {Promise<object>} The merged, validated config with a github_token() getter.
 */
export async function loadConfig(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const env = opts._env || process.env;

  // Layer 3 (lowest priority): user-level config file
  const userConfigPath = join(homedir(), '.config', 'clagentic', 'triage', 'config.json');
  const userConfig = await tryReadJson(userConfigPath);

  // Layer 2: project-level config file
  let projectConfig = null;
  if (opts.configPath) {
    projectConfig = await tryReadJson(opts.configPath);
    if (projectConfig === null) {
      throw new ConfigError(`Config file not found: ${opts.configPath}`);
    }
  } else {
    const projectConfigPath = join(cwd, 'triage.config.json');
    projectConfig = await tryReadJson(projectConfigPath);
  }

  // Layer 1 (highest priority): environment variables
  const envConfig = configFromEnv(env);

  // Merge: defaults ← user config ← project config ← env vars
  let merged = defaults();
  if (userConfig !== null) {
    merged = deepMerge(merged, userConfig);
  }
  if (projectConfig !== null) {
    merged = deepMerge(merged, projectConfig);
  }
  if (Object.keys(envConfig).length > 0) {
    merged = deepMerge(merged, envConfig);
  }

  // Deprecation shim: router_url → runner_url.
  // If a config file supplied the old router_url key and runner_url was not set,
  // migrate the value and warn. runner_url is the canonical key going forward.
  if (merged.router_url && !merged.runner_url) {
    process.stderr.write(
      '[clagentic:triage] DEPRECATED: config key "router_url" has been renamed to "runner_url". ' +
      'Please update your config file.\n',
    );
    merged.runner_url = merged.router_url;
  }
  // Remove the legacy key so it does not appear in the validated object.
  delete merged.router_url;

  // Deprecation shim: model: "clagentic:router" without an explicit runner set.
  // If the user has not migrated to the runner field, emit a warning and apply
  // the equivalent runner selection automatically.
  if (
    merged.model === 'clagentic:router' &&
    merged.runner === 'claude-cli'
  ) {
    process.stderr.write(
      '[clagentic:triage] DEPRECATED: model: "clagentic:router" is deprecated. ' +
      'Set runner: "clagentic-router" and model: "auto" in your config instead.\n',
    );
    merged.runner = 'clagentic-router';
    merged.model = 'auto';
  }

  validate(merged);

  // Attach the token getter. Reads at call time so rotation works without reload.
  // The token is never stored on the config object.
  Object.defineProperty(merged, 'github_token', {
    enumerable: false,
    configurable: false,
    value: () => env.CLAGENTIC_TRIAGE_GITHUB_TOKEN || null,
  });

  return merged;
}
