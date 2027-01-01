/**
 * Tests for src/lifecycle.js (T6, lr-d557)
 *
 * Uses a fake adapter double — no real GitHub calls. Covers:
 *   - isMergedToDefaultBranch detection
 *   - applyMergeTransition -> status/awaiting-release (never released)
 *   - the release step -> the issues of the pull requests in a release are told;
 *     a stable release also applies released and closes
 *   - the single-status invariant on both transitions
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isMergedToDefaultBranch,
  applyMergeTransition,
  applyReleaseTransition,
  createLifecycleBackoffState,
  runLifecycleCycle,
} from '../src/lifecycle.js';
import { enqueue, readAll } from '../src/queue.js';
import * as githubAdapter from '../src/adapters/github.js';
import { runPipeline } from '../src/pipeline.js';
import { startLlmStub } from './fixtures/llm-stub.js';
import { routeEvent, main } from '../src/cli.js';

const { AdapterError } = githubAdapter;

function makeConfig(overrides = {}) {
  return {
    // Watch scope defaults to exactly the fixtures' own repo ("owner/repo") so
    // same-repo release-transition tests pass the scope check by default.
    // Cross-repo scope tests below override `source` explicitly.
    source: {
      repos: ['owner/repo'],
      org: null,
    },
    labels: {
      status_namespace: 'status',
      status_values: ['needs-triage', 'in-review', 'awaiting-release', 'in-beta', 'released'],
      not_planned_values: ['wontfix', 'duplicate', 'invalid'],
      axes: { kind: [], priority: [], area: [] },
    },
    ...overrides,
  };
}

/**
 * Fake adapter with in-memory per-(repo,number) label/state store, plus a
 * configurable get_pr_closing_issues stub for the merge-path tests.
 */
function makeFakeAdapter({ initialLabels = {}, closingIssues = [], crossRepoRefs = [] } = {}) {
  const state = {
    labels: { ...initialLabels }, // key: "repo#number" -> string[]
    closed: new Set(),            // key: "repo#number"
    labelCalls: [],
    unlabelCalls: [],
    closeCalls: [],
  };

  const key = (repo, number) => `${repo}#${number}`;

  const adapter = {
    async get_pr_closing_issues() {
      return { closingIssues, crossRepoRefs };
    },
    async get_item_labels(_config, event) {
      return state.labels[key(event.repo, event.number)] ?? [];
    },
    async label_item(_config, event, labels) {
      const k = key(event.repo, event.number);
      state.labelCalls.push({ repo: event.repo, number: event.number, labels });
      const current = state.labels[k] ?? [];
      state.labels[k] = [...new Set([...current, ...labels])];
    },
    async unlabel_item(_config, event, label) {
      const k = key(event.repo, event.number);
      state.unlabelCalls.push({ repo: event.repo, number: event.number, label });
      state.labels[k] = (state.labels[k] ?? []).filter((l) => l !== label);
    },
    async close_item_completed(_config, event) {
      state.closeCalls.push({ repo: event.repo, number: event.number });
      state.closed.add(key(event.repo, event.number));
    },
  };

  return { adapter, state };
}

function makeMergedPrEvent(overrides = {}) {
  return {
    id: 'owner/repo#7',
    type: 'pr',
    repo: 'owner/repo',
    number: 7,
    metadata: {
      merged: true,
      base_ref: 'main',
      default_branch: 'main',
    },
    ...overrides,
  };
}

describe('isMergedToDefaultBranch', () => {
  it('returns true for a merged PR whose base_ref matches default_branch', () => {
    assert.equal(isMergedToDefaultBranch(makeMergedPrEvent()), true);
  });

  it('returns false for a merged PR into a non-default branch', () => {
    const event = makeMergedPrEvent({ metadata: { merged: true, base_ref: 'release/1.x', default_branch: 'main' } });
    assert.equal(isMergedToDefaultBranch(event), false);
  });

  it('returns false for an unmerged PR', () => {
    const event = makeMergedPrEvent({ metadata: { merged: false, base_ref: 'main', default_branch: 'main' } });
    assert.equal(isMergedToDefaultBranch(event), false);
  });

  it('returns false when default_branch is unresolved (null)', () => {
    const event = makeMergedPrEvent({ metadata: { merged: true, base_ref: 'main', default_branch: null } });
    assert.equal(isMergedToDefaultBranch(event), false);
  });

  it('returns false for a non-PR event', () => {
    assert.equal(isMergedToDefaultBranch({ type: 'issue', metadata: {} }), false);
  });
});

describe('applyMergeTransition', () => {
  it('applies status/awaiting-release to each same-repo closing issue', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      closingIssues: [
        { owner: 'owner', repo: 'repo', number: 42, title: 'Bug', url: 'https://x/42', state: 'OPEN' },
      ],
    });

    const result = await applyMergeTransition(config, adapter, makeMergedPrEvent());

    assert.equal(result.applied, true);
    assert.deepEqual(result.issues, [{ repo: 'owner/repo', number: 42, labeled: true }]);
    assert.deepEqual(state.labels['owner/repo#42'], ['status/awaiting-release']);
    // Merge must NEVER apply released — the #1 invariant for this task.
    assert.ok(!state.labels['owner/repo#42'].includes('status/released'));
  });

  it('is idempotent — a second run for an item already awaiting-release is a no-op', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      initialLabels: { 'owner/repo#42': ['status/awaiting-release'] },
      closingIssues: [
        { owner: 'owner', repo: 'repo', number: 42, title: 'Bug', url: 'https://x/42', state: 'OPEN' },
      ],
    });

    const result = await applyMergeTransition(config, adapter, makeMergedPrEvent());

    assert.deepEqual(result.issues, [{ repo: 'owner/repo', number: 42, labeled: false }]);
    assert.equal(state.labelCalls.length, 0);
    assert.equal(state.unlabelCalls.length, 0);
  });

  it('removes a prior status/* label (single-status invariant)', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      initialLabels: { 'owner/repo#42': ['status/in-review'] },
      closingIssues: [
        { owner: 'owner', repo: 'repo', number: 42, title: 'Bug', url: 'https://x/42', state: 'OPEN' },
      ],
    });

    await applyMergeTransition(config, adapter, makeMergedPrEvent());

    assert.deepEqual(state.labels['owner/repo#42'], ['status/awaiting-release']);
    assert.deepEqual(state.unlabelCalls, [{ repo: 'owner/repo', number: 42, label: 'status/in-review' }]);
  });

  it('is a no-op when the PR was not merged to the default branch', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      closingIssues: [{ owner: 'owner', repo: 'repo', number: 42, title: 'Bug', url: 'https://x/42', state: 'OPEN' }],
    });

    const event = makeMergedPrEvent({ metadata: { merged: true, base_ref: 'feature/x', default_branch: 'main' } });
    const result = await applyMergeTransition(config, adapter, event);

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.labelCalls.length, 0);
  });

  it('handles multiple closing issues in one PR', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      closingIssues: [
        { owner: 'owner', repo: 'repo', number: 42, title: 'A', url: 'https://x/42', state: 'OPEN' },
        { owner: 'owner', repo: 'repo', number: 43, title: 'B', url: 'https://x/43', state: 'OPEN' },
      ],
    });

    const result = await applyMergeTransition(config, adapter, makeMergedPrEvent());

    assert.equal(result.issues.length, 2);
    assert.deepEqual(state.labels['owner/repo#42'], ['status/awaiting-release']);
    assert.deepEqual(state.labels['owner/repo#43'], ['status/awaiting-release']);
  });
});

// ---------------------------------------------------------------------------
// runLifecycleCycle / createLifecycleBackoffState (lr-b3a052)
// ---------------------------------------------------------------------------

function makeOpenPrEvent(overrides = {}) {
  return {
    id: 'owner/repo#7',
    type: 'pr',
    repo: 'owner/repo',
    number: 7,
    metadata: { merged: false, draft: false, updated_at: '2026-07-14T10:00:00Z' },
    ...overrides,
  };
}

/**
 * A minimal fake list_lifecycle_events-capable adapter for runLifecycleCycle
 * tests. routeFn is injected separately per test (mirrors cli.js's routeEvent
 * being passed in rather than imported, to avoid a lifecycle.js -> cli.js
 * import cycle).
 */
function makeCycleAdapter({ mergedPrs = [], releases = [], openPrs = [] } = {}) {
  return {
    async list_lifecycle_events() {
      return { mergedPrs, releases, openPrs };
    },
  };
}

describe('createLifecycleBackoffState', () => {
  it('returns a fresh state with no active backoff and an empty seen-PR map', () => {
    const state = createLifecycleBackoffState();
    assert.equal(state.backoffUntilMs, 0);
    assert.equal(state.seenOpenPrs.size, 0);
  });
});

describe('runLifecycleCycle', () => {
  it('routes every merged PR / release / open PR event and reports counts', async () => {
    const config = makeConfig();
    const openPr = makeOpenPrEvent();
    const adapter = makeCycleAdapter({ openPrs: [openPr] });
    const state = createLifecycleBackoffState();
    const routed = [];
    const routeFn = async (_cfg, event) => {
      routed.push(event);
      return { applied: true };
    };

    const result = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.deepEqual(routed, [openPr]);
    assert.equal(result.open_prs, 1);
    assert.equal(result.open_prs_skipped_unchanged, 0);
    assert.equal(result.applied, 1);
    assert.equal(result.rate_limited, false);
    assert.equal(result.skipped_backoff, false);
  });

  it('call-volume reduction: skips an open PR whose updated_at is unchanged since the last cycle', async () => {
    const config = makeConfig();
    const openPr = makeOpenPrEvent();
    const adapter = makeCycleAdapter({ openPrs: [openPr] });
    const state = createLifecycleBackoffState();
    let routeCalls = 0;
    const routeFn = async () => {
      routeCalls += 1;
      return { applied: false };
    };

    const first = await runLifecycleCycle(config, adapter, routeFn, state);
    const second = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.equal(routeCalls, 1);
    assert.equal(first.open_prs_skipped_unchanged, 0);
    assert.equal(second.open_prs_skipped_unchanged, 1);
  });

  it('re-routes an open PR once its updated_at changes', async () => {
    const config = makeConfig();
    const state = createLifecycleBackoffState();
    let routeCalls = 0;
    const routeFn = async () => {
      routeCalls += 1;
      return { applied: false };
    };

    const staleAdapter = makeCycleAdapter({ openPrs: [makeOpenPrEvent()] });
    await runLifecycleCycle(config, staleAdapter, routeFn, state);

    const freshAdapter = makeCycleAdapter({
      openPrs: [makeOpenPrEvent({ metadata: { merged: false, draft: false, updated_at: '2026-07-14T11:00:00Z' } })],
    });
    await runLifecycleCycle(config, freshAdapter, routeFn, state);

    assert.equal(routeCalls, 2);
  });

  it('on a rate_limited error, stops routing further events in the same cycle and sets a backoff window', async () => {
    const config = makeConfig();
    const first = makeOpenPrEvent({ number: 1 });
    const second = makeOpenPrEvent({ number: 2 });
    const adapter = makeCycleAdapter({ openPrs: [first, second] });
    const state = createLifecycleBackoffState();
    const routed = [];
    const routeFn = async (_cfg, event) => {
      routed.push(event);
      throw new AdapterError('get_pr_closing_issues GraphQL rate limit: API rate limit exceeded (Retry-After: 30s)', 'rate_limited');
    };

    const before = Date.now();
    const result = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.deepEqual(routed, [first]); // stopped after the first failure — never tried `second`
    assert.equal(result.rate_limited, true);
    assert.ok(state.backoffUntilMs >= before + 30_000);
    assert.ok(state.backoffUntilMs <= before + 31_000);
  });

  it('skips list_lifecycle_events and routeFn entirely while a backoff window is active', async () => {
    const config = makeConfig();
    const state = createLifecycleBackoffState();
    state.backoffUntilMs = Date.now() + 60_000;
    let listCalled = false;
    const adapter = {
      async list_lifecycle_events() {
        listCalled = true;
        return { mergedPrs: [], releases: [], openPrs: [] };
      },
    };
    const routeFn = async () => ({ applied: false });

    const result = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.equal(listCalled, false);
    assert.equal(result.skipped_backoff, true);
  });

  it('resumes routing once the backoff window elapses', async () => {
    const config = makeConfig();
    const state = createLifecycleBackoffState();
    state.backoffUntilMs = Date.now() - 1; // already elapsed
    const adapter = makeCycleAdapter({ openPrs: [makeOpenPrEvent()] });
    let routeCalls = 0;
    const routeFn = async () => {
      routeCalls += 1;
      return { applied: false };
    };

    const result = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.equal(routeCalls, 1);
    assert.equal(result.skipped_backoff, false);
  });

  it('falls back to the default 1-hour backoff when the rate-limited error carries no parseable hint', async () => {
    const config = makeConfig();
    const adapter = makeCycleAdapter({ openPrs: [makeOpenPrEvent()] });
    const state = createLifecycleBackoffState();
    const routeFn = async () => {
      throw new AdapterError('get_pr_closing_issues rate limited: HTTP 403', 'rate_limited');
    };

    const before = Date.now();
    await runLifecycleCycle(config, adapter, routeFn, state);

    const oneHourMs = 60 * 60 * 1000;
    assert.ok(state.backoffUntilMs >= before + oneHourMs - 1000);
    assert.ok(state.backoffUntilMs <= before + oneHourMs + 1000);
  });

  it('puts a non-rate-limited failure into retry and routes the other items', async () => {
    const config = makeConfig();
    const adapter = makeCycleAdapter({ openPrs: [makeOpenPrEvent({ number: 1 }), makeOpenPrEvent({ number: 2 })] });
    const state = createLifecycleBackoffState();
    const routed = [];
    const routeFn = async (_cfg, event) => {
      routed.push(event.number);
      if (event.number === 1) {
        throw new AdapterError('something else went wrong', 'forbidden');
      }
      return { applied: false };
    };

    const result = await runLifecycleCycle(config, adapter, routeFn, state);

    assert.deepEqual(routed, [1, 2]);
    assert.equal(result.failed, 1);
    assert.equal(state.backoffUntilMs, 0);
  });
});

// ---------------------------------------------------------------------------
// The sweep's record of work done (DD-019): the real adapter module and the
// real routeEvent against a stubbed global fetch that counts requests by kind.
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();

function rawPr(number, mergedAt, updatedAt = mergedAt) {
  return { number, body: '', merged_at: mergedAt, updated_at: updatedAt, base: { ref: 'main' }, user: { login: 'someone' } };
}

function rawRelease(id, publishedAt, body) {
  return { id, tag_name: `v${id}`, draft: false, body, published_at: publishedAt };
}

/** Every merged PR N closes issue 1000+N. */
function makeGitHub({ pulls = [], releases = [] } = {}) {
  const github = { pulls, releases, asked: [], counts: {}, labelled: [], onClosingIssues: null };
  const count = (kind) => { github.counts[kind] = (github.counts[kind] ?? 0) + 1; };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

  github.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    if (pathname === '/graphql') {
      const { number } = JSON.parse(init.body).variables;
      count('graphql');
      github.asked.push(number);
      const override = github.onClosingIssues?.(number);
      if (override) {
        return json(...override);
      }
      const node = { number: 1000 + number, repository: { owner: { login: 'owner' }, name: 'repo' } };
      return json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [node] } } } } });
    }
    if (pathname === '/repos/owner/repo') {
      return json({ default_branch: 'main' });
    }
    if (pathname === '/repos/owner/repo/releases') {
      return json(github.releases);
    }
    if (pathname === '/repos/owner/repo/pulls') {
      if (searchParams.get('state') === 'open') {
        return json([]);
      }
      count('pullsPage');
      const page = Number(searchParams.get('page') ?? 1);
      const sorted = [...github.pulls].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      const next = new URL(url);
      next.searchParams.set('page', String(page + 1));
      const headers = sorted.length > page * 100 ? { Link: `<${next}>; rel="next"` } : {};
      return json(sorted.slice((page - 1) * 100, page * 100), 200, headers);
    }
    if (pathname.startsWith('/repos/owner/repo/issues/')) {
      if (method === 'GET') {
        count('issueRead');
        return json({ labels: [] });
      }
      count(method === 'PATCH' ? 'close' : pathname.endsWith('/comments') ? 'comment' : 'label');
      if (method === 'POST' && pathname.endsWith('/labels')) {
        github.labelled.push(...JSON.parse(init.body).labels);
      }
      return json({});
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  };
  return github;
}

describe('runLifecycleCycle — record of work done', () => {
  let dir;
  let realFetch;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lifecycle-state-'));
    realFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    mock.restoreAll();
    mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  });

  const stateFile = () => join(dir, 'state.json');
  const readState = async () => JSON.parse(await readFile(stateFile(), 'utf8')).repos['owner/repo'];
  const writeState = (rec) =>
    writeFile(stateFile(), JSON.stringify({ version: 1, repos: { 'owner/repo': { done: {}, retry: {}, ...rec } } }));

  function setup(data, overrides = {}) {
    const github = makeGitHub(data);
    globalThis.fetch = github.fetch;
    const config = makeConfig({ github_token: () => 'test-token', lifecycle_state: stateFile(), ...overrides });
    const cycle = (state) => runLifecycleCycle(config, githubAdapter, routeEvent, state);
    return { github, cycle };
  }

  const later = (ms) => mock.timers.setTime(Date.now() + ms);
  const quiet = () => ['log', 'warn', 'error'].map((name) => mock.method(console, name, () => {}));

  it('AC1: asks nothing about merged PRs and releases that are done', async (t) => {
    quiet();
    const { github, cycle } = setup({
      pulls: [rawPr(1, ago(3)), rawPr(2, ago(2))],
      releases: [rawRelease(5, ago(1), 'Closes #42')],
    });
    await cycle(createLifecycleBackoffState());
    github.counts = {};

    const result = await cycle(createLifecycleBackoffState());

    t.diagnostic(`AC1 second cycle requests: ${JSON.stringify(github.counts)}`);
    assert.deepEqual(github.counts, { pullsPage: 1 });
    assert.deepEqual([result.merged_prs, result.releases, result.already_done], [0, 0, 3]);
  });

  it('AC2: a first run leaves everything older than 24 hours alone', async (t) => {
    const [log] = quiet();
    const { github, cycle } = setup({
      pulls: [rawPr(9999, ago(1)), ...Array.from({ length: 478 }, (_, i) => rawPr(i + 1, ago(30 + i)))],
      releases: Array.from({ length: 65 }, (_, i) => rawRelease(i + 1, ago(30 + i), `Closes #${i + 1}`)),
    });

    const result = await cycle(createLifecycleBackoffState());

    t.diagnostic(`AC2 first cycle requests: ${JSON.stringify(github.counts)}`);
    assert.deepEqual(github.asked, [9999]);
    assert.deepEqual(github.counts, { pullsPage: 1, graphql: 1, issueRead: 1, label: 1 });
    assert.deepEqual([result.merged_prs, result.releases, result.already_done], [1, 0, 65]);
    assert.match(log.mock.calls[0].arguments[0], /repo=owner\/repo since=\S+ older_releases_taken_as_done=65/);
  });

  it('AC3: after a stop, routes each PR merged since the record once, past 500 closed ones', async () => {
    quiet();
    const { github, cycle } = setup({ pulls: [rawPr(1, ago(30)), rawPr(2, ago(10))] });
    await cycle(createLifecycleBackoffState());
    assert.deepEqual(github.asked, [2]);

    mock.timers.enable({ apis: ['Date'], now: Date.now() + 240 * HOUR });
    github.pulls.push(rawPr(3, ago(200)), rawPr(4, ago(199)));
    for (let n = 100; n < 700; n += 1) {
      github.pulls.push(rawPr(n, null, ago(n / 10)));
    }

    await cycle(createLifecycleBackoffState());
    await cycle(createLifecycleBackoffState());

    assert.deepEqual(github.asked, [2, 3, 4]);
    // since has moved to 24 hours before the newest merge, so 1 and 2 are dropped.
    assert.deepEqual(Object.keys((await readState()).done), ['3', '4']);
  });

  for (const newProcess of [false, true]) {
    it(`AC4: resumes after a rate limit without asking again (new process: ${newProcess})`, async () => {
      quiet();
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { github, cycle } = setup({ pulls: [rawPr(1, ago(3)), rawPr(2, ago(2)), rawPr(3, ago(1))] });
      github.onClosingIssues = (n) =>
        n === 2 ? [{ errors: [{ type: 'RATE_LIMITED', message: 'slow down' }] }, 200, { 'Retry-After': '30' }] : null;
      const state = createLifecycleBackoffState();

      const limited = await cycle(state);
      assert.equal(limited.rate_limited, true);
      assert.deepEqual(Object.keys((await readState()).done), ['1']);

      github.onClosingIssues = null;
      later(31_000);
      await cycle(newProcess ? createLifecycleBackoffState() : state);

      assert.deepEqual(github.asked, [1, 2, 2, 3]);
    });
  }

  it('AC5: one failing PR waits alone and holds since back', async () => {
    quiet();
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const failedAt = ago(80);
    await writeState({ since: ago(100), baseline: ago(100) });
    const { github, cycle } = setup({ pulls: [rawPr(1, ago(90)), rawPr(2, failedAt), rawPr(3, ago(1))] });
    github.onClosingIssues = (n) => (n === 2 ? [{ message: 'boom' }, 500] : null);
    const state = createLifecycleBackoffState();

    const first = await cycle(state);
    assert.deepEqual([first.merged_prs, first.failed], [2, 1]);
    assert.equal((await readState()).since, failedAt);

    await cycle(state);
    assert.deepEqual(github.asked, [1, 2, 3]);

    later(61_000);
    await cycle(createLifecycleBackoffState());
    assert.deepEqual(github.asked, [1, 2, 3, 2]);
    assert.equal((await readState()).retry['2'].attempts, 2);
  });

  it('routes a release again after the retried merge it covers, so released stays last', async () => {
    quiet();
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const gh = makeReleaseRepo({ pulls: [pull(5, [42])] });
    gh.releases.push(gh.stable);
    gh.merged = [rawPr(5, ago(4))];
    gh.failMerge = true;
    globalThis.fetch = gh.fetch;
    const config = makeConfig({ github_token: () => 'test-token', lifecycle_state: stateFile() });
    const state = createLifecycleBackoffState();
    await runLifecycleCycle(config, githubAdapter, routeEvent, state);

    gh.failMerge = false;
    gh.writes.length = 0;
    later(61_000);
    await runLifecycleCycle(config, githubAdapter, routeEvent, state);

    assert.deepEqual(gh.writes, [...relabel(42, 'awaiting-release'), ...relabel(42, 'released')]);
  });

  it('AC9: keeps a malformed record file aside and goes on', async () => {
    const [, , error] = quiet();
    await writeFile(stateFile(), '{"version":1,"repos":');
    const { github, cycle } = setup({ pulls: [rawPr(1, ago(1))] });

    await cycle(createLifecycleBackoffState());

    const kept = (await readdir(dir)).find((name) => name.startsWith('state.json.corrupt-'));
    assert.equal(await readFile(join(dir, kept), 'utf8'), '{"version":1,"repos":');
    assert.match(error.mock.calls[0].arguments[0], /is unusable/);
    assert.deepEqual(github.asked, [1]);
  });

  it('AC9: remembers in memory when the record file cannot be written', async () => {
    const [, , error] = quiet();
    await symlink(join(dir, 'gone'), join(dir, 'dangling'));
    const { github, cycle } = setup(
      { pulls: [rawPr(1, ago(1))] },
      { lifecycle_state: join(dir, 'dangling', 'state.json') },
    );
    const state = createLifecycleBackoffState();

    await cycle(state);
    await cycle(state);

    assert.match(error.mock.calls[0].arguments[0], /could not be written/);
    assert.deepEqual(github.asked, [1]);
  });

  it('AC7: watch never runs two cycles at once, and one that threw is followed by the next', async (t) => {
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      source: { adapter: 'github', repos: ['owner/repo'] },
      lifecycle_state: stateFile(),
    }));
    globalThis.fetch = async () => new Response('{}');
    // Keep the CLI away from this machine's own config, env file and state.
    const { HOME, CLAGENTIC_TRIAGE_ENV_FILE } = process.env;
    process.env.HOME = dir;
    delete process.env.CLAGENTIC_TRIAGE_ENV_FILE;
    t.after(() => {
      if (HOME === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = HOME;
      }
      if (CLAGENTIC_TRIAGE_ENV_FILE !== undefined) {
        process.env.CLAGENTIC_TRIAGE_ENV_FILE = CLAGENTIC_TRIAGE_ENV_FILE;
      }
    });
    const lines = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      mock.method(stream, 'write', (chunk, ...rest) =>
        (String(chunk).startsWith('[clagentic') ? lines.push(String(chunk)) > 0 : write(chunk, ...rest)));
    }
    mock.method(process, 'exit', () => {});
    mock.timers.enable({ apis: ['setTimeout'] });
    const flush = async () => {
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    let started = 0;
    let release = null;
    const adapter = {
      async list_events() {
        started += 1;
        if (started === 2) {
          await new Promise((_, reject) => { release = () => reject(new Error('cycle failed')); });
        }
        return [];
      },
      async list_issues_by_label() {
        return [];
      },
      async list_lifecycle_events() {
        return { mergedPrs: [], releases: [], openPrs: [] };
      },
    };
    quiet();
    const handlers = process.listeners('SIGINT');

    await main(['node', 'cli', 'watch', '--config', configPath, '--interval', '1'], {
      loadAdapter: async () => adapter,
    });
    mock.timers.tick(1000);
    await flush();
    mock.timers.tick(10_000);
    await flush();
    assert.equal(started, 2, 'no cycle starts beside a running one');

    release();
    await flush();
    mock.timers.tick(1000);
    await flush();
    assert.equal(started, 3);
    assert.ok(lines.some((line) => line.includes('cycle error: cycle failed')));
    assert.ok(lines.some((line) => line.includes('lifecycle cycle: merged_prs=0 releases=0 ')));

    for (const handler of process.listeners('SIGINT').filter((h) => !handlers.includes(h))) {
      handler();
      process.removeListener('SIGINT', handler);
    }
  });
});

// ---------------------------------------------------------------------------
// The release step (DD-021): the real adapter, routeEvent, the cycle and the
// CLI against a stubbed global fetch.
// ---------------------------------------------------------------------------

/**
 * A repo with releases v1 (old, stable), v2 (prerelease) and v3 (stable). The
 * commits of any range are one merge commit per pull request in `pulls`.
 */
function makeReleaseRepo({ pulls = [], issues = {}, notes = '' } = {}) {
  const release = (id, hours, prerelease) => ({
    id, tag_name: `v${id}`, prerelease, draft: false, body: notes,
    published_at: ago(hours), html_url: `https://example.test/releases/v${id}`,
  });
  const gh = {
    pulls, issues: {}, writes: [], reads: [], fail: {}, ranges: [],
    releases: [release(1, 100, false)],
    beta: release(2, 3, true),
    stable: release(3, 2, false),
  };
  for (const n of Object.keys(issues).length ? Object.keys(issues) : pulls.flatMap((p) => p.closes)) {
    gh.issues[n] = { state: 'OPEN', stateReason: null, comments: [], labels: ['status/awaiting-release'], ...issues[n] };
  }
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const sha = (pull) => `sha${pull.number}`;

  const pullNode = (pull) => ({
    number: pull.number,
    merged: true,
    mergedAt: ago(10),
    lastEditedAt: pull.edits ? ago(5) : null,
    authorAssociation: pull.association ?? 'NONE',
    author: { login: 'outsider', __typename: 'User' },
    repository: { nameWithOwner: 'owner/repo' },
    mergeCommit: { oid: pull.mergeCommit ?? sha(pull) },
    // A paged pull request gives its first closing issue now and the rest after.
    closingIssuesReferences: connection(closingNodes(pull.paged ? pull.closes.slice(0, 1) : pull.closes), pull.paged),
  });
  const closingNodes = (numbers) => numbers.map((n) => ({
    number: n, url: `https://example.test/issues/${n}`,
    state: gh.issues[n]?.state, stateReason: gh.issues[n]?.stateReason,
    repository: { nameWithOwner: 'owner/repo' },
  }));
  const connection = (nodes, hasNextPage = false) => ({ pageInfo: { hasNextPage: Boolean(hasNextPage), endCursor: 'next' }, nodes });

  gh.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    const failure = gh.fail[`${method} ${pathname}`];
    if (failure) {
      return json(...failure);
    }
    gh.reads.push(`${method} ${pathname}`);
    if (pathname === '/graphql') {
      const { query, variables } = JSON.parse(init.body);
      const answer = (repository) => json({ data: { repository } });
      const numbered = gh.pulls.find((p) => p.number === variables.number);
      const committed = (oid) => gh.pulls.find((p) => sha(p) === oid);
      if (query.includes('userContentEdits')) {
        const nodes = numbered.edits.map((login) => ({ editedAt: ago(5), editor: login ? { login } : null }));
        return answer({ pullRequest: { userContentEdits: connection(nodes) } });
      }
      if (variables.oid !== undefined) {
        return answer({ object: { associatedPullRequests: connection([pullNode(committed(variables.oid))]) } });
      }
      if (variables.number !== undefined && variables.after !== undefined) {
        const rest = closingNodes(numbered.closes.slice(1));
        return answer({ pullRequest: { closingIssuesReferences: connection(rest) } });
      }
      if (variables.number !== undefined) {
        if (gh.failMerge) {
          return json({ message: 'boom' }, 500);
        }
        const nodes = numbered.closes.map((n) => ({ number: n, repository: { owner: { login: 'owner' }, name: 'repo' } }));
        return answer({ pullRequest: { closingIssuesReferences: { nodes } } });
      }
      const repository = {};
      for (const [key, oid] of Object.entries(variables).filter(([k]) => /^c\d+$/.test(k))) {
        const pull = committed(oid);
        const nodes = pull && !pull.paged ? [pullNode(pull)] : [];
        repository[key] = { associatedPullRequests: connection(nodes, pull?.paged) };
      }
      return answer(repository);
    }
    if (pathname === '/user') {
      return json({ login: 'triage-bot' });
    }
    if (pathname === '/repos/owner/repo') {
      return json({ default_branch: 'main' });
    }
    if (pathname === '/repos/owner/repo/pulls') {
      return json(searchParams.get('state') === 'closed' ? (gh.merged ?? []) : []);
    }
    if (pathname === '/repos/owner/repo/releases') {
      return json(gh.releases);
    }
    if (pathname.startsWith('/repos/owner/repo/releases/tags/')) {
      const found = gh.releases.find((r) => pathname.endsWith(`/${r.tag_name}`));
      return found ? json(found) : json({}, 404);
    }
    if (pathname.startsWith('/repos/owner/repo/compare/')) {
      const page = Number(searchParams.get('page') ?? 1);
      if (page === 1) {
        gh.ranges.push(pathname.split('/').pop());
      }
      const all = [...gh.pulls.map(sha), ...Array.from({ length: gh.filler ?? 0 }, (_, i) => `f${i}`)];
      const next = new URL(url);
      next.searchParams.set('page', String(page + 1));
      return json(
        { total_commits: all.length, commits: all.slice((page - 1) * 100, page * 100).map((s) => ({ sha: s })) },
        200,
        all.length > page * 100 ? { Link: `<${next}>; rel="next"` } : {},
      );
    }
    const [, number, rest] = /^\/repos\/owner\/repo\/issues\/(\d+)\/?(.*)$/.exec(pathname);
    const issue = gh.issues[number];
    if (method === 'GET' && rest === '') {
      return json({
        number: Number(number), title: `Issue ${number}`, state: 'open', labels: issue.labels,
        user: { login: 'reporter', type: 'User' }, repository_url: 'https://api.github.com/repos/owner/repo',
      });
    }
    if (method === 'GET') {
      return rest === 'comments' ? json(issue.comments) : json({ labels: issue.labels });
    }
    const body = init.body ? JSON.parse(init.body) : null;
    if (rest === 'comments') {
      gh.writes.push(`comment ${number}`);
      const id = issue.comments.length + 1;
      const html_url = `https://example.test/issues/${number}#c${id}`;
      issue.comments.push({ id, body: body.body, created_at: new Date().toISOString(), html_url, user: { login: 'triage-bot' } });
      return json({ html_url });
    }
    if (method === 'PATCH') {
      gh.writes.push(`close ${number} ${body.state_reason}`);
      issue.state = 'CLOSED';
    } else if (method === 'DELETE') {
      gh.writes.push(`unlabel ${number}`);
      issue.labels = issue.labels.filter((l) => l !== decodeURIComponent(rest.split('/')[1]));
    } else {
      gh.writes.push(`label ${number} ${body.labels}`);
      issue.labels.push(...body.labels);
    }
    return json({});
  };
  return gh;
}

const pull = (number, closes, more = {}) => ({ number, closes, ...more });
const relabel = (n, status) => [`unlabel ${n}`, `label ${n} status/${status}`];
const stableWrites = (n) => [`comment ${n}`, ...relabel(n, 'released'), `close ${n} completed`];
const betaWrites = (n) => [`comment ${n}`, ...relabel(n, 'in-beta')];
const BETA_TEXT =
  'The change for this issue is in the beta release [v2](https://example.test/releases/v2), which you can try now. ' +
  'We will post here again when it is in a stable release.\n\n<!-- clagentic-triage:release kind=prerelease version=v2 -->';
const STABLE_TEXT =
  'The change for this issue is released in [v3](https://example.test/releases/v3).' +
  '\n\n<!-- clagentic-triage:release kind=stable version=v3 -->';

describe('release step', () => {
  let dir;
  let realFetch;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'release-step-'));
    realFetch = globalThis.fetch;
    for (const name of ['log', 'warn', 'error']) {
      mock.method(console, name, () => {});
    }
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    mock.restoreAll();
    mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  });

  const config = (more = {}) => makeConfig({
    github_token: () => 'test-token',
    lifecycle_state: join(dir, 'state.json'),
    pending_queue: join(dir, 'pending.jsonl'),
    ...more,
  });
  function repo(data) {
    const gh = makeReleaseRepo(data);
    globalThis.fetch = gh.fetch;
    return gh;
  }
  const cycle = (state = createLifecycleBackoffState()) => runLifecycleCycle(config(), githubAdapter, routeEvent, state);

  it('AC1-AC3: a beta comments and sets in-beta, the stable release releases and closes, notes are not read', async () => {
    const gh = repo({ pulls: [pull(1, [42])], notes: 'Closes #8, closes [#421](https://example.test/issues/421)' });

    gh.releases.push(gh.beta);
    await cycle();
    assert.deepEqual(gh.writes, betaWrites(42));
    assert.deepEqual(gh.issues[42].labels, ['status/in-beta']);
    assert.equal(gh.issues[42].comments[0].body, BETA_TEXT);

    gh.writes.length = 0;
    gh.releases.push(gh.stable);
    await cycle();
    await cycle();

    assert.deepEqual(gh.writes, stableWrites(42));
    assert.equal(gh.issues[42].comments[1].body, STABLE_TEXT);
    assert.deepEqual(gh.issues[42].labels, ['status/released']);
    assert.deepEqual(gh.ranges, ['v1...v2', 'v1...v3']);
    assert.ok(!gh.reads.some((r) => /issues\/(8|421)\b/.test(r)));
  });

  const ownBeta = { body: BETA_TEXT.replace('version=v2', 'version=v3'), user: { login: 'triage-bot' } };
  const person = { body: 'It still fails for me.', user: { login: 'someone', type: 'User' } };
  const outsider = (edits) => ({ edits });
  const TOLD = [
    ['AC4: a link added after the merge by somebody else counts', outsider(['maintainer']), {}, stableWrites(42)],
    ['AC4: one added by an author with rights counts', { edits: ['outsider'], association: 'COLLABORATOR' }, {}, stableWrites(42)],
    ['AC4: one added by an author without rights does not', outsider(['outsider']), {}, []],
    ['AC15: nor when somebody else edits the text after him', outsider(['maintainer', 'outsider']), {}, []],
    ['an edit whose editor is no longer named counts as the author\'s', outsider([null]), {}, []],
    ['a pull request whose merge commit is outside the range does not count', { mergeCommit: 'elsewhere' }, {}, []],
    ['pull requests of a commit and closing issues are read to the last page', { paged: true, closes: [42, 43] }, {}, [...stableWrites(42), ...stableWrites(43)]],
    ['AC16: a person wrote after the beta notice, so it stays open', {}, { 42: { comments: [ownBeta, person] } }, stableWrites(42).slice(0, 3)],
    ['a login ending in [bot] is not a person, whatever its type', {}, { 42: { comments: [ownBeta, { body: 'Note.', user: { login: 'helper[bot]', type: 'User' } }] } }, stableWrites(42)],
    ['AC17: the beta notice of the same tag does not stand for the stable one', {}, { 42: { comments: [ownBeta] } }, stableWrites(42)],
  ];
  for (const [title, more, issues, writes] of TOLD) {
    it(title, async () => {
      const gh = repo({ pulls: [pull(1, [42], more)], issues });
      gh.releases.push(gh.stable);
      await cycle();
      assert.deepEqual(gh.writes, writes);
    });
  }

  for (const newProcess of [false, true]) {
    it(`AC5: a server error at one of three issues is retried alone (new process: ${newProcess})`, async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const gh = repo({ pulls: [pull(1, [41]), pull(2, [42]), pull(3, [43])] });
      gh.releases.push(gh.stable);
      gh.fail['POST /repos/owner/repo/issues/42/comments'] = [{}, 500];
      const state = createLifecycleBackoffState();

      assert.equal((await cycle(state)).failed, 1);
      assert.deepEqual(gh.writes, [...stableWrites(41), ...stableWrites(43)]);

      gh.fail = {};
      gh.writes.length = 0;
      mock.timers.setTime(Date.now() + 61_000);
      await cycle(newProcess ? createLifecycleBackoffState() : state);

      assert.deepEqual(gh.writes, stableWrites(42));
      assert.deepEqual(Object.values(gh.issues).map((i) => i.comments.length), [1, 1, 1]);
    });
  }

  const LEFT_OPEN = [
    ['AC10: an issue left open gets one pending entry that names the tag', {}, 1],
    ['AC10: an issue with a pending entry gets none', { pending: true }, 0],
    ['a failed write of the entry fails the release, and the retry posts nothing twice', { locked: true }, 1],
  ];
  for (const [title, row, added] of LEFT_OPEN) {
    it(title, async (t) => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const gh = repo({ pulls: [pull(1, [42])], issues: { 42: { comments: [ownBeta, person] } } });
      gh.releases.push(gh.stable);
      const queue = join(dir, 'pending.jsonl');
      const own = config(row.locked ? { queue_lock_timeout_ms: 0 } : {});
      if (row.pending) {
        await enqueue(own, {
          event: { id: 'owner/repo#42', repo: 'owner/repo', number: 42 },
          assessment: { verdict: 'accept', confidence: 0.9 }, queue_reason: 'awaiting_approval',
        });
      }
      if (row.locked) {
        await writeFile(`${queue}.lock`, JSON.stringify({ pid: process.pid, token: 'held', acquired_at: new Date().toISOString() }));
      }
      const state = createLifecycleBackoffState();
      const first = await runLifecycleCycle(own, githubAdapter, routeEvent, state);
      assert.equal(first.failed, row.locked ? 1 : 0);
      if (row.locked) {
        await rm(`${queue}.lock`);
      }
      mock.timers.setTime(Date.now() + 61_000);
      await runLifecycleCycle(own, githubAdapter, routeEvent, state);

      // Read before release-notice runs, so the entry is the sweep's own.
      const entries = await readAll(own);
      const left = entries.filter((i) => i.queue_reason === 'left_open_at_release');
      assert.equal(left.length, added);
      assert.equal(entries.length, 1);
      if (added) {
        assert.deepEqual(
          [left[0].status, left[0].release_tag, left[0].assessment.not_assessed, left[0].event.title],
          ['pending', 'v3', true, 'Issue 42'],
        );
      }

      const configPath = join(dir, 'config.json');
      await writeFile(configPath, JSON.stringify({ source: { repos: ['owner/repo'] }, pending_queue: queue }));
      const saved = { ...process.env };
      process.env.HOME = dir;
      process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN = 'test-token';
      delete process.env.CLAGENTIC_TRIAGE_ENV_FILE;
      t.after(() => { process.env = saved; });
      const write = process.stdout.write.bind(process.stdout);
      mock.method(process.stdout, 'write', (chunk, ...rest) => (typeof chunk === 'string' ? true : write(chunk, ...rest)));
      await main(['node', 'cli', 'release-notice', 'owner/repo', 'v3', '--config', configPath]);

      assert.deepEqual(await readAll(own), entries);
      assert.deepEqual(gh.writes, stableWrites(42).slice(0, 3));
    });
  }

  it("AC6: a stranger's comment holding the mark suppresses nothing", async () => {
    const forged = { body: STABLE_TEXT, user: { login: 'someone' } };
    const gh = repo({ pulls: [pull(1, [42])], issues: { 42: { comments: [forged] } } });
    gh.releases.push(gh.stable);
    await cycle();
    assert.deepEqual(gh.writes, stableWrites(42));
  });

  it('AC7: releases recorded by the version before are done, also after a retried merge', async () => {
    const gh = repo({ pulls: [pull(1, [42])] });
    gh.releases.push(gh.beta, gh.stable);
    const done = Object.fromEntries(gh.releases.map((r) => [`release-${r.id}`, 'a'.repeat(64)]));
    const rec = { since: ago(100), baseline: ago(100), done, retry: {} };
    await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, repos: { 'owner/repo': rec } }));

    const result = await cycle();

    assert.equal(result.already_done, 3);
    assert.deepEqual(gh.writes, []);
    assert.deepEqual(gh.ranges, []);
  });

  it('AC8: closed and unreachable issues', async () => {
    const gh = repo({
      pulls: [pull(1, [41, 42, 43, 44])],
      issues: {
        41: { state: 'CLOSED', stateReason: 'NOT_PLANNED' },
        42: { state: 'CLOSED', stateReason: 'COMPLETED' },
        43: {},
        44: {},
      },
    });
    gh.releases.push(gh.stable);
    gh.fail['GET /repos/owner/repo/issues/43/comments'] = [{ message: 'This issue was deleted' }, 410];
    gh.fail['POST /repos/owner/repo/issues/44/comments'] = [{ message: 'Unable to create comment because issue is locked.' }, 403];

    const result = await cycle();

    assert.deepEqual(gh.writes, stableWrites(42).slice(0, 3));
    assert.deepEqual([result.releases, result.failed], [1, 0]);
  });

  it('AC11: reads every page of 1200 commits; a rate limit stops the cycle and loses nothing', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const gh = repo({ pulls: [pull(1, [41]), pull(2, [42])] });
    gh.filler = 1198;
    gh.releases.push(gh.stable);
    gh.fail['POST /repos/owner/repo/issues/42/comments'] = [{}, 403, { 'Retry-After': '30' }];
    const state = createLifecycleBackoffState();

    const limited = await cycle(state);
    assert.equal(limited.rate_limited, true);
    assert.equal(state.backoffUntilMs, Date.now() + 30_000);
    assert.equal(gh.reads.filter((r) => r.includes('/compare/')).length, 12);
    assert.equal(gh.reads.filter((r) => r === 'POST /graphql').length, 30);

    gh.fail = {};
    gh.writes.length = 0;
    mock.timers.setTime(Date.now() + 31_000);
    await cycle(state);
    assert.deepEqual(gh.writes, stableWrites(42));
  });

  it('AC13: a merge sets awaiting-release over in-beta, the further beta sets it back', async () => {
    const gh = repo({ pulls: [pull(1, [42])] });
    gh.releases.push(gh.beta);
    await cycle();

    gh.pulls = [pull(5, [42])];
    const merged = { id: 'owner/repo#5', type: 'pr', repo: 'owner/repo', number: 5, metadata: { merged: true, base_ref: 'main', default_branch: 'main' } };
    await routeEvent(config(), merged, githubAdapter);
    assert.deepEqual(gh.issues[42].labels, ['status/awaiting-release']);

    gh.releases.push({ ...gh.beta, id: 4, tag_name: 'v4', published_at: ago(1) });
    await cycle();

    assert.deepEqual(gh.issues[42].labels, ['status/in-beta']);
    assert.equal(gh.issues[42].comments.length, 2);
  });

  const KEPT = [
    ['AC14: a vocabulary without in-beta gets the comment and no label', ['awaiting-release', 'released'], 'status/awaiting-release'],
    ['AC14: an issue that carries released keeps it at a prerelease', ['in-beta', 'released'], 'status/released'],
  ];
  for (const [title, status_values, label] of KEPT) {
    it(title, async () => {
      const gh = repo({ pulls: [pull(1, [42])], issues: { 42: { labels: [label] } } });
      gh.releases.push(gh.beta);
      const own = { ...config(), labels: { ...makeConfig().labels, status_values } };

      await runLifecycleCycle(own, githubAdapter, routeEvent, createLifecycleBackoffState());

      assert.deepEqual(gh.writes, ['comment 42']);
      assert.deepEqual(gh.issues[42].labels, [label]);
    });
  }

  // A release notice answers the entries that waited before it (DD-024).
  const entry = (n, queuedAt) => ({
    id: `item-${n}-${queuedAt.slice(0, 19)}`, queued_at: queuedAt, status: 'pending', queue_reason: 'awaiting_approval',
    event: { id: `owner/repo#${n}`, repo: 'owner/repo', number: n }, assessment: { verdict: 'accept', confidence: 0.9 },
  });
  const queueFile = () => join(dir, 'pending.jsonl');
  const write = (...entries) => writeFile(queueFile(), entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const statuses = async () => (await readAll(config())).map((e) => e.status);

  /** `release-notice owner/repo <tag>` through main; returns what it printed. */
  async function releaseNotice(t, tag, ...flags) {
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({ source: { repos: ['owner/repo'] }, pending_queue: queueFile() }));
    const saved = { ...process.env };
    process.env.HOME = dir;
    process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN = 'test-token';
    delete process.env.CLAGENTIC_TRIAGE_ENV_FILE;
    let printed = '';
    const real = process.stdout.write.bind(process.stdout);
    const stdout = mock.method(process.stdout, 'write', (chunk, ...rest) =>
      (typeof chunk === 'string' ? ((printed += chunk), true) : real(chunk, ...rest)));
    try {
      await main(['node', 'cli', 'release-notice', ...flags, 'owner/repo', tag, '--config', configPath]);
    } finally {
      stdout.mock.restore();
      process.env = saved;
    }
    return printed;
  }

  const notice = (text, created_at) => ({ id: 1, body: text, created_at, html_url: 'https://example.test/n', user: { login: 'triage-bot' } });

  const WAITING = [
    {
      name: 'AC1 AC4: a beta takes the waiting entry off, the polls are quiet, and a person\'s message gives one new entry',
      run: async () => {
        const llm = await startLlmStub({
          verdict: 'accept', confidence: 0.9, reasoning: 'ok',
          suggested_action: { classes: ['respond'], body: 'Noted.', dispatch_target: null, labels: [] },
        });
        try {
          const gh = repo({ pulls: [pull(1, [42])] });
          // The model stub listens on the host; everything else is the repository stub.
          globalThis.fetch = (url, init) => (String(url).startsWith(llm.url) ? realFetch(url, init) : gh.fetch(url, init));
          gh.releases.push(gh.beta);
          await write(entry(42, ago(20)));
          await cycle();
          const [answered] = await readAll(config());
          assert.deepEqual(gh.writes, betaWrites(42));
          assert.deepEqual(
            [answered.status, answered.resolved_action, answered.comment_url],
            ['answered', 'release_notice', 'https://example.test/issues/42#c1'],
          );

          const own = config({ runner: 'openai-compatible', runner_url: llm.url, model: 'm', task_index: join(dir, 'tasks.jsonl') });
          const poll = async () => {
            const event = await githubAdapter.get_item(own, { repo: 'owner/repo', number: 42 });
            event.metadata.updated_at = new Date(Date.now() + 120_000).toISOString();
            await runPipeline(own, [event], githubAdapter);
          };
          await poll();
          await poll();
          assert.equal(llm.prompts.length, 0);

          gh.issues[42].comments.push({ id: 9, body: 'It still fails.', created_at: new Date().toISOString(), user: { login: 'someone', type: 'User' } });
          await poll();
          await poll();
          assert.equal(llm.prompts.length, 1);
          assert.deepEqual(await statuses(), ['answered', 'pending']);
        } finally {
          await llm.close();
        }
      },
    },
    {
      name: 'AC2: release-notice over a notice that stands posts nothing; the dry run names the entry and writes nothing',
      run: async (t) => {
        const gh = repo({ pulls: [pull(1, [42])], issues: { 42: { comments: [notice(STABLE_TEXT, ago(1))] } } });
        gh.releases.push(gh.stable);
        await write(entry(42, ago(20)));
        const before = await readFile(queueFile(), 'utf8');
        const [{ id }] = await readAll(config());

        const dry = await releaseNotice(t, 'v3', '--dry-run');
        assert.ok(dry.includes(`owner/repo#42: comment already there, label released, take off entries ${id}, close as completed\n`), dry);
        assert.equal(await readFile(queueFile(), 'utf8'), before);
        assert.deepEqual(gh.writes, []);

        const real = await releaseNotice(t, 'v3');
        assert.ok(real.includes(`take off entries ${id}`), real);
        assert.deepEqual(gh.writes, stableWrites(42).slice(1));
        assert.deepEqual(await statuses(), ['answered']);
      },
    },
    ...[['older', 20], ['newer', 1]].map(([age, hours]) => ({
      name: `AC3: a person wrote after the beta notice, so a pending entry ${age} than it stays and the issue open`,
      run: async (t) => {
        const beta = notice(BETA_TEXT, ago(2));
        const gh = repo({ pulls: [pull(1, [42])], issues: { 42: { comments: [beta, person] } } });
        await write(entry(42, ago(hours)));
        gh.releases.push(gh.beta);
        await releaseNotice(t, 'v2');
        assert.deepEqual(await statuses(), ['pending']);
        gh.releases.push({ ...gh.beta, id: 4, tag_name: 'v4' });
        await releaseNotice(t, 'v4');
        assert.deepEqual(await statuses(), ['pending']);
        gh.releases.push(gh.stable);
        await releaseNotice(t, 'v3');
        assert.deepEqual(await statuses(), ['pending']);
        assert.equal(gh.issues[42].state, 'OPEN');
      },
    })),
    {
      name: 'AC5: a queue that cannot be written fails the release, and the retry posts nothing twice and takes the entry off',
      run: async () => {
        mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const gh = repo({ pulls: [pull(1, [42])] });
        gh.releases.push(gh.beta);
        await write(entry(42, ago(20)));
        const own = config({ queue_lock_timeout_ms: 0 });
        await writeFile(`${queueFile()}.lock`, JSON.stringify({ pid: process.pid, token: 'held', acquired_at: new Date().toISOString() }));
        const state = createLifecycleBackoffState();

        assert.equal((await runLifecycleCycle(own, githubAdapter, routeEvent, state)).failed, 1);
        assert.deepEqual(await statuses(), ['pending']);
        await rm(`${queueFile()}.lock`);
        mock.timers.setTime(Date.now() + 61_000);
        await runLifecycleCycle(own, githubAdapter, routeEvent, state);

        assert.equal(gh.issues[42].comments.length, 1);
        assert.deepEqual(await statuses(), ['answered']);
      },
    },
    {
      name: 'AC6: an entry queued after the notice and one of another issue stay, an issue without an entry gets none',
      run: async () => {
        const gh = repo({
          pulls: [pull(1, [42, 43])],
          issues: { 42: { comments: [notice(STABLE_TEXT, ago(5))] }, 43: {} },
        });
        gh.releases.push(gh.stable);
        await write(entry(42, ago(20)), entry(42, ago(1)), entry(7, ago(20)));

        await cycle();

        assert.deepEqual(await statuses(), ['answered', 'pending', 'pending']);
        assert.deepEqual((await readAll(config())).map((e) => e.event.number), [42, 42, 7]);
      },
    },
  ];
  for (const row of WAITING) {
    it(row.name, row.run);
  }

  it('two deliveries of one release at once post one comment', async () => {
    const gh = repo({ pulls: [pull(1, [42])] });
    gh.releases.push(gh.beta);
    const event = await githubAdapter.get_release_by_tag(config(), 'owner/repo', 'v2');

    await Promise.all([1, 2].map(() => applyReleaseTransition(config(), githubAdapter, event)));

    assert.deepEqual(gh.writes, betaWrites(42));
  });

  it('counts only the App bot as its own comment under App auth', async () => {
    const app = { source: { github_app_id: '123' } };
    const own = (user, via) => githubAdapter.is_own_comment(app, { user: { type: user }, performed_via_github_app: via });
    assert.deepEqual(
      await Promise.all([
        own('Bot', { id: 123 }),
        own('Bot', { client_id: '123' }),
        own('User', { id: 123 }),
        own('Bot', { id: 9 }),
        own('User', null),
      ]),
      [true, true, false, false, false],
    );
  });

  it('AC9: release-notice prints on a dry run, posts once, then nothing', async (t) => {
    const gh = repo({ pulls: [pull(1, [42])] });
    gh.releases.push(gh.stable);
    const configPath = join(dir, 'config.json');
    const stateFile = join(dir, 'state.json');
    await writeFile(configPath, JSON.stringify({ source: { repos: ['owner/repo'] }, lifecycle_state: stateFile }));
    const record = JSON.stringify({ version: 1, repos: { 'owner/repo': { since: ago(9), baseline: ago(1), done: { 'release-3': 'x' }, retry: {} } } });
    await writeFile(stateFile, record);
    const saved = { ...process.env };
    process.env.HOME = dir;
    process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN = 'test-token';
    delete process.env.CLAGENTIC_TRIAGE_ENV_FILE;
    t.after(() => { process.env = saved; });
    let printed = '';
    const write = process.stdout.write.bind(process.stdout);
    mock.method(process.stdout, 'write', (chunk, ...rest) =>
      (typeof chunk === 'string' ? ((printed += chunk), true) : write(chunk, ...rest)));
    const run = (...flags) => main(['node', 'cli', 'release-notice', ...flags, 'owner/repo', 'v3', '--config', configPath]);

    await run('--dry-run');
    assert.deepEqual(gh.writes, []);
    assert.ok(printed.includes('owner/repo#42: comment, label released, close as completed\n'));
    assert.ok(printed.includes('The change for this issue is released in [v3](https://example.test/releases/v3).\n'));

    await run();
    await run();

    assert.deepEqual(gh.writes, stableWrites(42));
    assert.equal(await readFile(stateFile, 'utf8'), record);
  });
});
