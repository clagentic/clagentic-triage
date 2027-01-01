/**
 * Release notice — the one function that tells an issue its change is out
 * (T3, lr-f848; DD-021), for both ways in: the release step
 * (src/lifecycle.js) and the inbound status hook (src/status_hook.js).
 *
 * It is ticketing-agnostic: it never imports a dispatcher or an adapter and
 * works through the adapter-level primitives (post_comment, list_comments,
 * is_own_comment, get_item_labels, label_item, unlabel_item).
 *
 * Nothing twice: every comment ends in a hidden marker naming the kind and the
 * version, and a marker counts only in a comment written by the identity triage
 * posts with, so nobody else can suppress a notice by pasting one. An adapter
 * that cannot tell its own comments posts no notice.
 */

import { resolveVocabulary } from './labels.js';
import { applyStatus, statusLabel } from './status_transition.js';

/** The status/* values of a stable release and of a prerelease (DD-012). */
const RELEASED_STATUS_VALUE = 'released';
const IN_BETA_STATUS_VALUE = 'in-beta';

/**
 * Hidden marker, last in the comment; task_id is present for the status hook
 * only, and a marker without a kind is a stable one.
 */
const MARKER_RE = /<!-- clagentic-triage:release (?:task_id=(.*?) )?(?:kind=(prerelease|stable) )?version=(.*?) -->\s*$/;

function _marker(task_id, kind, version) {
  const task = task_id ? `task_id=${task_id} ` : '';
  return `<!-- clagentic-triage:release ${task}kind=${kind} version=${version ?? ''} -->`;
}

/** "v1.2.0" and "1.2.0" name one version. */
const _sameVersion = (a, b) => a.replace(/^v(?=\d)/, '') === b.replace(/^v(?=\d)/, '');

/**
 * The status/* value a notice sets, or null for none. A prerelease never takes
 * `released` back, and an operator vocabulary without `in-beta` gets no label.
 */
async function _statusFor(config, adapter, event, prerelease) {
  if (!prerelease) {
    return RELEASED_STATUS_VALUE;
  }
  if (!resolveVocabulary(config).status_values.includes(IN_BETA_STATUS_VALUE)) {
    console.warn(
      `[status] "${IN_BETA_STATUS_VALUE}" is not in labels.status_values; ` +
      `status not applied for event ${event.repo}#${event.number}`,
    );
    return null;
  }
  const labels = await adapter.get_item_labels(config, event);
  return labels.includes(statusLabel(config, RELEASED_STATUS_VALUE)) ? null : IN_BETA_STATUS_VALUE;
}

/**
 * Render the comment body from the operator's configured template.
 *
 * Template placeholders: {version}, {task_url}, {task_id}, {repo}, {number}.
 * Unset placeholders in the payload render as an empty string rather than
 * throwing, so a partial payload never crashes the notifier.
 *
 * @param {string} template
 * @param {object} vars
 * @returns {string}
 */
function _renderTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_match, key) => {
    const value = vars[key];
    return value === null || value === undefined ? '' : String(value);
  });
}

/** Status-hook template used when the operator has not configured one. */
const DEFAULT_TEMPLATE = 'Shipped in {version}: {task_url}';

export const DEFAULT_PRERELEASE_TEMPLATE =
  'The change for this issue is in the beta release [{version}]({release_url}), which you can try now. ' +
  'We will post here again when it is in a stable release.';

export const DEFAULT_RELEASE_TEMPLATE = 'The change for this issue is released in [{version}]({release_url}).';

function _template(config, key, fallback) {
  const value = config?.release_notify?.[key];
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/**
 * What the thread says: `told`, our own comment already carries this notice (a
 * marker with a task_id and one without cover each other; two tasks do not);
 * `answered`, a person wrote after our own prerelease notice.
 */
async function _readThread(config, adapter, comments, task_id, kind, version) {
  let told = false;
  let answered = false;
  let beta = false;
  for (const comment of comments) {
    if (!(await adapter.is_own_comment(config, comment))) {
      answered ||= beta && comment.user?.type !== 'Bot';
      continue;
    }
    const found = MARKER_RE.exec(comment.body ?? '');
    if (!found) {
      continue;
    }
    const [, foundTask, foundKind = 'stable', foundVersion] = found;
    beta ||= foundKind === 'prerelease';
    told ||=
      foundKind === kind &&
      _sameVersion(foundVersion, String(version ?? '')) &&
      !(foundTask && task_id && foundTask !== task_id);
  }
  return { told, answered };
}

/** Per issue, so two deliveries of one release cannot both find no marker. */
const _turns = new Map();

function _inTurn(key, task) {
  const run = (_turns.get(key) ?? Promise.resolve()).then(task);
  // The chain only orders the callers; each one gets its own failure from `run`.
  const settled = run.catch(() => {}).then(() => {
    if (_turns.get(key) === settled) {
      _turns.delete(key);
    }
  });
  _turns.set(key, settled);
  return run;
}

/**
 * Post the release notice on one item and set its only status/* label:
 * `released`, or `in-beta` for a prerelease. Safe to repeat: a notice already there is
 * not posted again and a label already there is left.
 *
 * @param {object} config
 * @param {object} adapter - source adapter (post_comment, list_comments,
 *   is_own_comment, get_item_labels, label_item, unlabel_item)
 * @param {object} target
 * @param {string} target.repo    - "owner/repo"
 * @param {number} target.number  - issue/PR number
 * @param {string} [target.url]
 * @param {string|null} [target.version]
 * @param {boolean} [target.prerelease] - prerelease text and in-beta
 * @param {string} [target.release_url] - the release step
 * @param {string} [target.task_id]     - the status hook; comment_template unless prerelease
 * @param {string|null} [target.task_url]
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] - write nothing; say what would be posted
 * @returns {Promise<{ posted: boolean, labeled: boolean, told: boolean, answered: boolean,
 *   refused: boolean, status: string|null, body: string, comment_url: string|null }>}
 *   told: the notice was already there; answered: a person wrote after our
 *   prerelease notice; refused: nothing is done, the adapter cannot tell its
 *   own comments; status: the status/* value it sets
 */
export async function applyReleaseNotice(config, adapter, target, { dryRun = false } = {}) {
  const { repo, number, url, task_id, task_url = null, version = null, release_url = null, prerelease = false } = target;
  const event = { repo, number, url };

  let template;
  if (prerelease) {
    template = _template(config, 'prerelease_template', DEFAULT_PRERELEASE_TEMPLATE);
  } else if (task_id !== undefined) {
    template = _template(config, 'comment_template', DEFAULT_TEMPLATE);
  } else {
    template = _template(config, 'release_template', DEFAULT_RELEASE_TEMPLATE);
  }
  // The status hook has no release address: a link left empty becomes its text.
  const body = _renderTemplate(template, { version, release_url, task_url, task_id, repo, number })
    .replace(/\[([^\]]*)\]\(\)/g, '$1');

  const nothing = { posted: false, labeled: false, told: false, answered: false, refused: false, status: null, body, comment_url: null };
  if (typeof adapter.is_own_comment !== 'function') {
    console.warn(
      `[release] no notice on ${repo}#${number}: the adapter has no is_own_comment, ` +
      'so it cannot tell its own comments from anybody else\'s',
    );
    return { ...nothing, refused: true };
  }

  const kind = prerelease ? 'prerelease' : 'stable';
  return _inTurn(`${repo}#${number}`, async () => {
    const comments = await adapter.list_comments(config, event);
    const { told, answered } = await _readThread(config, adapter, comments, task_id, kind, version);

    const status = await _statusFor(config, adapter, event, prerelease);

    let commentUrl = null;
    let posted = false;
    let labeled = false;
    if (!dryRun) {
      if (!told) {
        commentUrl = await adapter.post_comment(config, event, `${body}\n\n${_marker(task_id, kind, version)}`);
        posted = true;
      }
      if (status !== null) {
        labeled = await applyStatus(config, adapter, event, status);
      }
    }

    return { ...nothing, posted, labeled, told, answered, status, comment_url: commentUrl };
  });
}
