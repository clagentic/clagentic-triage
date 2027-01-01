/**
 * reply, review --json, override's output and the answered status (DD-022),
 * through the CLI main and runPipeline with the real adapter. GitHub is a
 * stubbed fetch, the model a local stub and the queue a temporary file.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { runPipeline } from '../src/pipeline.js';
import { enqueue, readAll, resolveItem } from '../src/queue.js';
import * as github from '../src/adapters/github.js';
import { startLlmStub } from './fixtures/llm-stub.js';

const API = '/repos/owner/repo/issues';
const TEXT = 'Thanks, we could reproduce it.\r\nA fix is being worked on.\n';
const ASSESSED = { verdict: 'accept', confidence: 0.9, suggested_action: { classes: ['respond'], body: 'hi', labels: [] } };
const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
const later = () => new Date(Date.now() + 60_000).toISOString();

let dir;
let gh;
let config;
let configPath;
let llm;
let printed;
let exitCode;
let savedEnv;
const realFetch = globalThis.fetch;

function makeGitHub() {
  const state = { issues: {}, requests: [], failRead: new Set(), nextId: 100 };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  state.issue = (number, more = {}) => {
    state.issues[number] = { state: 'open', comments: [], updated_at: ago(1), ...more };
    return state.issues[number];
  };
  state.comment = (number, body, login = 'someone', type = 'User') => {
    const id = state.nextId += 1;
    // GitHub stamps by the whole second.
    const at = `${new Date().toISOString().slice(0, 19)}Z`;
    const comment = { id, body, user: { login, type }, created_at: at, html_url: `https://example.test/c/${id}` };
    Object.assign(state.issues[number], { updated_at: at }).comments.push(comment);
    return comment;
  };
  state.writes = () => state.requests.filter((r) => !r.startsWith('GET '));
  state.fetch = async (url, init = {}) => {
    const { hostname, pathname } = new URL(url);
    if (hostname !== 'api.github.com') {
      return realFetch(url, init);
    }
    const method = init.method ?? 'GET';
    state.requests.push(`${method} ${pathname}`);
    if (pathname === '/user') {
      return json({ login: 'triage-bot' });
    }
    const found = /^\/repos\/owner\/repo\/issues\/(\d+)(\/comments)?$/i.exec(pathname);
    const issue = found && state.issues[found[1]];
    if (!issue) {
      return json({ message: 'Not Found' }, 404);
    }
    if (found[2]) {
      if (method === 'POST') {
        return json(state.comment(found[1], JSON.parse(init.body).body, 'triage-bot'), 201);
      }
      const read = json(issue.comments);
      state.afterRead?.();
      state.afterRead = null;
      return read;
    }
    if (state.failRead.has(Number(found[1]))) {
      return json({ message: 'boom' }, 500);
    }
    return json({
      number: Number(found[1]), title: `Issue ${found[1]}`, body: 'It fails.', state: issue.state,
      updated_at: issue.updated_at, comments: issue.comments.length,
      user: { login: 'reporter', type: 'User' }, repository_url: 'https://api.github.com/repos/owner/repo',
      ...(issue.pr ? { pull_request: {} } : {}),
    });
  };
  return state;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'triage-reply-'));
  gh = makeGitHub();
  gh.issue(42);
  globalThis.fetch = gh.fetch;
  llm = await startLlmStub({
    verdict: 'accept', confidence: 0.9, reasoning: 'ok',
    suggested_action: { classes: ['respond'], body: 'Noted.', dispatch_target: null, labels: [] },
  });
  configPath = join(dir, 'config.json');
  const settings = {
    source: { repos: ['owner/repo'] }, pending_queue: join(dir, 'pending.jsonl'),
    task_index: join(dir, 'tasks.jsonl'), runner: 'openai-compatible', runner_url: llm.url, model: 'm',
    queue_lock_timeout_ms: 1,
  };
  await writeFile(configPath, JSON.stringify(settings));
  config = { ...settings, github_token: () => 'test-token' };
  savedEnv = { ...process.env };
  process.env.HOME = dir;
  process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN = 'test-token';
  delete process.env.CLAGENTIC_TRIAGE_ENV_FILE;
  printed = { out: '', err: '' };
  for (const [name, stream] of [['out', process.stdout], ['err', process.stderr]]) {
    const write = stream.write.bind(stream);
    // The test runner writes buffers of its own to the same streams.
    mock.method(stream, 'write', (chunk, ...rest) =>
      (typeof chunk === 'string' ? ((printed[name] += chunk), true) : write(chunk, ...rest)));
  }
  mock.method(process, 'exit', (code) => { exitCode ??= code; });
  mock.method(console, 'warn', () => {});
  mock.method(console, 'log', () => {});
  exitCode = undefined;
});

afterEach(async () => {
  mock.restoreAll();
  globalThis.fetch = realFetch;
  process.env = savedEnv;
  await llm.close();
  await rm(dir, { recursive: true, force: true });
});

async function cli(...args) {
  exitCode = undefined;
  printed.out = '';
  printed.err = '';
  await main(['node', 'cli.js', ...args, '--config', configPath]);
  return exitCode ?? 0;
}

async function bodyFile(text = TEXT) {
  const path = join(dir, 'answer.md');
  await writeFile(path, text);
  return path;
}

const reply = async (text, ...more) => cli('reply', 'owner/repo', '42', '--body-file', await bodyFile(text), ...more);

const queued = (number, more = {}) => enqueue(config, {
  event: { id: `owner/repo#${number}`, type: 'issue', repo: 'owner/repo', number, title: `Issue ${number}` },
  assessment: ASSESSED,
  queue_reason: 'awaiting_approval',
  ...more,
});

const holdLock = () => writeFile(
  `${config.pending_queue}.lock`,
  JSON.stringify({ pid: process.pid, token: 'held', acquired_at: new Date().toISOString() }),
);

describe('reply', () => {
  it('AC1: posts the text unchanged, answers the entry, touches no label', async () => {
    const before = gh.comment(42, 'Any news?');
    const item = await queued(42);

    assert.equal(await reply(TEXT), 0);

    const posted = gh.issues[42].comments.at(-1);
    assert.equal(posted.body, TEXT);
    assert.deepEqual(gh.writes(), [`POST ${API}/42/comments`]);
    const [entry] = await readAll(config);
    assert.deepEqual(
      [entry.status, entry.resolved_action, entry.comment_url, entry.consumed_comment.id],
      ['answered', 'respond', posted.html_url, before.id],
    );
    assert.equal(printed.out, `${posted.html_url}\nentries taken off the list: ${item.id}\n`);
  });

  const AGAIN = [
    { name: 'AC2: the same command a second time posts nothing', records: 1 },
    { name: 'AC2: a run whose queue write failed after the post is completed by the next', lock: true, records: 1 },
    { name: 'without a waiting entry one answered record is added, once', bare: true, records: 1 },
    { name: 'a repository typed in other letter case still finds the entry', repo: 'owner/REPO', records: 1 },
  ];
  for (const row of AGAIN) {
    it(row.name, async () => {
      if (!row.bare) await queued(42);
      if (row.lock) await holdLock();
      // Only with every repository of an owner watched is another letter case in scope.
      if (row.repo) {
        const settings = JSON.parse(await readFile(configPath, 'utf8'));
        await writeFile(configPath, JSON.stringify({ ...settings, source: { org: 'owner', repos: ['*'] } }));
      }
      const send = async (text) => cli('reply', row.repo ?? 'owner/repo', '42', '--body-file', await bodyFile(text));

      assert.equal(await send(TEXT), row.lock ? 1 : 0);
      const url = gh.issues[42].comments[0].html_url;
      if (row.lock) {
        assert.ok(printed.out === '' && printed.err.startsWith(`${url}\n`), printed.err);
        assert.match(printed.err, /Run the same command again/);
        assert.equal((await readAll(config))[0].status, 'pending');
        await rm(`${config.pending_queue}.lock`);
      }
      // Line endings and outer whitespace do not make it another text.
      assert.equal(await send(`\n${TEXT.replace('\r\n', '\n')}  `), 0);

      assert.equal(gh.writes().length, 1);
      const entries = await readAll(config);
      assert.equal(entries.length, row.records);
      assert.deepEqual([entries[0].status, entries[0].comment_url], ['answered', url]);
      if (row.bare) assert.equal(entries[0].assessment.not_assessed, true);
    });
  }

  const THREAD = [
    { name: 'AC3: a person wrote after our same text, so the entry stays', author: 'triage-bot', after: true, code: 1, posts: 0, status: 'pending' },
    { name: 'AC4: a stranger holding the same text suppresses nothing', author: 'stranger', code: 0, posts: 1, status: 'answered' },
  ];
  for (const row of THREAD) {
    it(row.name, async () => {
      gh.comment(42, TEXT, row.author);
      if (row.after) gh.comment(42, 'Still broken.');
      await queued(42);

      assert.equal(await reply(TEXT), row.code);

      assert.equal(gh.writes().length, row.posts);
      assert.equal((await readAll(config))[0].status, row.status);
      if (row.after) assert.match(printed.err, /a person wrote after it/);
    });
  }

  it('AC5: a dry run prints and writes nothing', async () => {
    const item = await queued(42);
    const bytes = await readFile(config.pending_queue);

    assert.equal(await reply(TEXT, '--dry-run'), 0);

    assert.deepEqual(gh.writes(), []);
    assert.deepEqual(await readFile(config.pending_queue), bytes);
    assert.equal(printed.out, `dry run: owner/repo#42 Issue 42\nwould post; entries it would take off: ${item.id}\n${TEXT}\n`);
  });

  it('reads standard input for --body-file -', async () => {
    await main(['node', 'cli.js', 'reply', 'owner/repo', '42', '--body-file', '-', '--config', configPath], {
      stdin: [Buffer.from('from '), Buffer.from('a pipe')],
    });
    assert.equal(gh.issues[42].comments[0].body, 'from a pipe');
  });

  const REFUSED = [
    ['a pull request number', { number: '7' }, /is a pull request/],
    ['an unknown number', { number: '9' }, /there is no issue/],
    ['an unwatched repository', { repo: 'owner/other' }, /not a watched repository/],
    ['an empty text', { text: ' \n' }, /the text is empty/],
    ['a text with the hidden mark', { text: 'x <!-- clagentic-triage:release kind=stable version=v1 -->' }, /mark of triage/],
    ['a misspelt --dry-run', { more: ['--dry-ran'] }, /Usage/],
  ];
  for (const [name, row, message] of REFUSED) {
    it(`AC6: posts nothing for ${name}`, async () => {
      gh.issue(7, { pr: true });
      const path = await bodyFile(row.text ?? TEXT);

      assert.equal(await cli('reply', row.repo ?? 'owner/repo', row.number ?? '42', '--body-file', path, ...(row.more ?? [])), 1);

      assert.match(printed.err, message);
      assert.deepEqual(gh.writes(), []);
      assert.deepEqual(await readAll(config), []);
    });
  }

  it('AC15: entries written by the version before keep their status and content', async () => {
    const old = ['pending', 'approved', 'rejected', 'overridden', 'dispatched', 'executing', 'superseded', 'failed'].map((status, i) => ({
      id: `old-${status}`, queued_at: ago(200), queue_reason: 'awaiting_approval',
      event: { id: `owner/repo#${i + 1}`, repo: 'owner/repo', number: i + 1 },
      assessment: ASSESSED, status, resolved_at: null, resolved_action: null, dispatch_results: null,
    }));
    const lines = [...old.map((r) => JSON.stringify(r)), 'not json'];
    await writeFile(config.pending_queue, `${lines.join('\n')}\n`);

    assert.equal(await reply(TEXT), 0);

    assert.deepEqual((await readFile(config.pending_queue, 'utf8')).trim().split('\n').slice(0, lines.length), lines);
  });
});

describe('review --json', () => {
  it('AC11: lists what waited long enough, oldest first, with the present state', async () => {
    const record = (number, hours, more = {}) => ({
      id: `w${number}`, queued_at: ago(hours), queue_reason: 'awaiting_approval', status: 'pending',
      event: { id: `owner/repo#${number}`, type: 'issue', repo: 'owner/repo', number, title: `Issue ${number}`, url: 'u', author: 'reporter' },
      assessment: ASSESSED,
      ...more,
    });
    const failed = {
      queue_reason: 'assessment_failed', retry: { attempts: 2, next_at: null },
      assessment: { verdict: 'escalate', confidence: 0, assessment_failed: { code: 'timeout', message: 'slow' } },
    };
    const leftOpen = {
      queue_reason: 'left_open_at_release', release_tag: 'v3', reassessed_from: 'w0',
      assessment: { verdict: 'none', confidence: 0, not_assessed: true },
    };
    await writeFile(config.pending_queue, [
      record(1, 5), record(2, 30, failed), record(3, 3, leftOpen), record(4, 100), record(5, 0.2),
    ].map((r) => `${JSON.stringify(r)}\n`).join(''));
    gh.issue(1);
    gh.issue(2);
    gh.issue(3);
    gh.issue(4, { state: 'closed' });
    gh.failRead.add(3);

    assert.equal(await cli('review', '--json', '--older-than', '1h'), 0);

    const report = JSON.parse(printed.out);
    assert.ok(Date.parse(report.made_at));
    assert.deepEqual(
      report.items.map((i) => [i.id, i.reason, i.state, i.assessed, i.verdict]),
      [
        ['w4', 'awaiting_approval', 'closed', true, 'accept'],
        ['w2', 'assessment_failed', 'open', false, null],
        ['w1', 'awaiting_approval', 'open', true, 'accept'],
        ['w3', 'left_open_at_release', null, false, null],
      ],
    );
    assert.equal(Math.round(report.items[0].age_seconds / 3600), 100);
    assert.deepEqual(report.items[1].failure, { code: 'timeout', message: 'slow' });
    assert.deepEqual(report.items[1].retry, { attempts: 2, next_at: null });
    assert.deepEqual([report.items[3].release_tag, report.items[3].reassessed_from], ['v3', 'w0']);

    await cli('review', '--older-than', '2d');
    assert.match(printed.out, /^1 item\(s\) with status: pending\n\n\[w4\]/);
  });

  const EDGES = [
    ['an empty list and exit 0 without entries', ['--json'], 0, /"items":\[\]/],
    ['exit 1 for a duration without a unit', ['--older-than', '5'], 1, /^$/],
    ['exit 1 for --older-than without a value', ['--older-than'], 1, /^$/],
  ];
  for (const [name, args, code, out] of EDGES) {
    it(`gives ${name}`, async () => {
      assert.equal(await cli('review', ...args), code);
      assert.match(printed.out, out);
    });
  }
});

describe('override', () => {
  const ROWS = [['respond', 'issue'], ['close', 'issue'], ['request_changes', 'pr'], ['approve', 'pr']];
  for (const [action, type] of ROWS) {
    it(`AC12: ${action} says that nothing was carried out`, async () => {
      const item = await queued(42, { event: { id: 'owner/repo#42', type, repo: 'owner/repo', number: 42 } });

      assert.equal(await cli('override', item.id, '--action', action), 0);

      assert.match(printed.out, /nothing was posted, closed or approved/);
      assert.equal(printed.out.includes('clagentic-triage reply owner/repo 42'), action === 'respond');
      assert.deepEqual(gh.writes(), []);
      const [entry] = await readAll(config);
      assert.deepEqual([entry.status, entry.resolved_action], ['overridden', action]);
    });
  }
});

describe('the poll and an answered issue', () => {
  const poll = async () => runPipeline(config, [await github.get_item(config, { repo: 'owner/repo', number: 42 })], github);
  const asked = () => gh.requests.filter((r) => r === `GET ${API}/42/comments`).length;

  const QUIET = [
    { name: 'AC7: no label change after the answer', updatedAt: () => ago(1), reads: 0 },
    { name: 'AC7: a label change after the answer, long past', updatedAt: later, sincePoll: 3_600_000, reads: 1 },
    { name: 'a message in the same second as the last look is still seen', updatedAt: later, sincePoll: 200, write: true },
  ];
  for (const row of QUIET) {
    it(row.name, async (t) => {
      await queued(42);
      await reply(TEXT);
      const updatedAt = `${row.updatedAt().slice(0, 19)}Z`;
      gh.issues[42].updated_at = updatedAt;
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(updatedAt) + (row.sincePoll ?? 0) });
      const before = asked();

      for (let i = 0; i < 3; i += 1) {
        await poll();
        // The stub stamps this with the second of the first look.
        if (row.write && i === 0) gh.comment(42, 'One more thing.');
      }

      assert.equal(asked() - before, row.write ? 2 : row.reads);
      assert.equal(llm.prompts.length, row.write ? 1 : 0);
      assert.equal((await readAll(config)).length, row.write ? 2 : 1);
    });
  }

  it('AC8: a person and then a bot write, which gives one new pending entry', async () => {
    const item = await queued(42);
    await reply(TEXT);
    gh.comment(42, 'It still fails.');
    gh.comment(42, 'Automated note.', 'helper[bot]', 'Bot');
    gh.issues[42].updated_at = later();

    await poll();
    await poll();

    const entries = await readAll(config);
    assert.equal(llm.prompts.length, 1);
    assert.match(llm.prompts[0], /It still fails\./);
    assert.deepEqual(entries.map((e) => [e.status, e.reassessed_from]), [['answered', undefined], ['pending', item.id]]);
  });

  const LATER = [
    { name: 'AC9: an issue without an entry is quiet after reply until a person writes' },
    { name: 'AC9: one whose entry was approved, too', status: 'approved' },
    { name: 'AC9: one whose entry was rejected, too', status: 'rejected' },
    { name: 'AC9: one whose entry was overridden, too', status: 'overridden' },
    { name: 'a pending entry behind a rejected one leaves an answered one newest', status: 'rejected', older: true },
    { name: 'a message posted while the answer is written is seen, on an empty thread', during: true },
    { name: 'and after an earlier comment', during: true, earlier: true },
    { name: 'and during the run that completes a failed record', during: true, completing: true },
  ];
  for (const row of LATER) {
    it(row.name, async () => {
      if (row.earlier) gh.comment(42, 'Any news?');
      if (row.older) await queued(42);
      if (row.status) await resolveItem(config, (await queued(42)).id, { action: row.status });
      if (row.completing) {
        await queued(42);
        await holdLock();
        assert.equal(await reply(TEXT), 1);
        await rm(`${config.pending_queue}.lock`);
      }
      if (row.during) gh.afterRead = () => gh.comment(42, 'One more thing.');
      assert.equal(await reply(TEXT), 0);
      assert.equal((await readAll(config)).at(-1).status, 'answered');
      if (row.older) assert.deepEqual((await readAll(config)).map((e) => e.status), ['answered', 'rejected', 'answered']);

      if (!row.during) {
        gh.issues[42].updated_at = later();
        await poll();
        assert.equal(llm.prompts.length, 0);
        gh.comment(42, 'One more thing.');
        gh.issues[42].updated_at = new Date(Date.now() + 120_000).toISOString();
      }
      await poll();

      assert.equal((await readAll(config)).at(-1).status, 'pending');
      assert.equal(llm.prompts.length, 1);
    });
  }
});
