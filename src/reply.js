/**
 * Answer an issue with a text somebody else wrote (DD-022): posted as it
 * stands, once, and the waiting entries of the issue are taken off the list.
 * The text is not judged. Nothing is labelled or closed.
 */

import { isPersonComment } from './awaiting_info.js';
import { answerIssue, readAll } from './queue.js';

/** Every hidden mark of triage starts like this; in our own comment one counts. */
const OWN_MARK = '<!-- clagentic-triage:';

const _comparable = (text) => (text ?? '').replace(/\r\n?/g, '\n').trim();

const _refused = (reason) => ({ ok: false, lines: [`clagentic-triage reply: ${reason}`] });

/**
 * Where the thread already holds this text: the index of our newest such comment
 * (-1 for none) and whether a person wrote after it.
 */
async function _findPosted(config, adapter, comments, text) {
  let unanswered = false;
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (!(await adapter.is_own_comment(config, comment))) {
      unanswered ||= isPersonComment(comment);
    } else if (_comparable(comment.body) === _comparable(text)) {
      return { index, unanswered };
    }
  }
  return { index: -1, unanswered: false };
}

/**
 * @param {object} config
 * @param {object} adapter - source adapter (is_repo_in_watch_scope, is_own_comment,
 *   get_item, list_comments, post_comment)
 * @param {object} opts
 * @param {string} opts.repo - "owner/repo"
 * @param {string} opts.number - issue number as given
 * @param {() => Promise<string>} opts.readText
 * @param {boolean} [opts.dryRun] - make no writing call
 * @returns {Promise<{ ok: boolean, lines: string[] }>} what to print; not ok means
 *   the command failed
 */
export async function replyToIssue(config, adapter, { repo, number, readText, dryRun = false }) {
  if (!/^[1-9]\d*$/.test(number) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return _refused(`not an issue: ${repo} ${number}`);
  }
  if (!adapter.is_repo_in_watch_scope(config, repo)) {
    return _refused(`${repo} is not a watched repository`);
  }
  if (typeof adapter.is_own_comment !== 'function' || typeof adapter.get_item !== 'function') {
    return _refused('nothing is posted: the adapter cannot read one issue or cannot tell its own comments');
  }

  let text;
  try {
    text = await readText();
  } catch (e) {
    return _refused(`cannot read the text: ${e.message}`);
  }
  if (text.trim() === '') {
    return _refused('the text is empty');
  }
  if (text.includes(OWN_MARK)) {
    return _refused(`the text holds a mark of triage itself ('${OWN_MARK}'), so it is not posted`);
  }

  const name = `${repo}#${number}`;
  const issue = await adapter.get_item(config, { repo, number: Number(number) });
  if (issue === null) {
    return _refused(`there is no issue ${name}`);
  }
  if (issue.type === 'pr') {
    return _refused(`${name} is a pull request; only issues are answered`);
  }

  // Just under the whole second, as the source stamps comments by the second.
  const readAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 1).toISOString();
  const comments = await adapter.list_comments(config, issue);
  const { index, unanswered } = await _findPosted(config, adapter, comments, text);
  const posted = index === -1 ? null : comments[index];
  if (unanswered) {
    return _refused(
      `this text is already on ${name} (${posted.html_url}) and a person wrote after it; ` +
      'that message is not answered, so nothing is posted and the entries stay',
    );
  }

  if (dryRun) {
    const waiting = (await readAll(config))
      .filter((item) => item.status === 'pending' && item.event.id === issue.id)
      .map((item) => item.id);
    const action = posted ? `already posted (${posted.html_url}), nothing would be posted` : 'would post';
    return {
      ok: true,
      lines: [
        `dry run: ${name} ${issue.title}`,
        `${action}; entries it would take off: ${waiting.join(', ') || '(none)'}`,
        text,
      ],
    };
  }

  const url = posted ? posted.html_url : await adapter.post_comment(config, issue, text);
  const before = (posted ? comments[index - 1] : comments.at(-1)) ?? null;
  let taken;
  try {
    taken = await answerIssue(config, {
      event: issue,
      comment_url: url,
      read_at: readAt,
      consumed_comment: before && { id: before.id ?? null, created_at: before.created_at ?? null },
    });
  } catch (e) {
    return {
      ok: false,
      lines: [
        url,
        `clagentic-triage reply: the comment is there, but it is not recorded: ${e.message}. ` +
        'Run the same command again to complete it; nothing is posted twice.',
      ],
    };
  }
  return { ok: true, lines: [url, `entries taken off the list: ${taken.join(', ') || '(none)'}`] };
}
