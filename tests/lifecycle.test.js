/**
 * Tests for src/lifecycle.js (T6, lr-d557)
 *
 * Uses a fake adapter double — no real GitHub calls. Covers:
 *   - isMergedToDefaultBranch detection
 *   - applyMergeTransition -> status/awaiting-release (never released)
 *   - applyReleaseTransition -> released + close (never awaiting-release)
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
import * as githubAdapter from '../src/adapters/github.js';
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
      status_values: ['needs-triage', 'in-review', 'awaiting-release', 'released'],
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

function makeReleaseEvent(overrides = {}) {
  return {
    id: 'owner/repo#release-1',
    type: 'release',
    repo: 'owner/repo',
    body: 'Closes #42',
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

describe('applyReleaseTransition', () => {
  it('applies released + closes the referenced same-repo issue', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      initialLabels: { 'owner/repo#42': ['status/awaiting-release'] },
    });

    const result = await applyReleaseTransition(config, adapter, makeReleaseEvent());

    assert.equal(result.applied, true);
    assert.deepEqual(result.issues, [{ repo: 'owner/repo', number: 42, labeled: true, closed: true }]);
    assert.deepEqual(state.labels['owner/repo#42'], ['status/released']);
    assert.ok(state.closed.has('owner/repo#42'));
  });

  it('removes the prior awaiting-release label — awaiting-release != released', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      initialLabels: { 'owner/repo#42': ['status/awaiting-release'] },
    });

    await applyReleaseTransition(config, adapter, makeReleaseEvent());

    assert.deepEqual(state.unlabelCalls, [{ repo: 'owner/repo', number: 42, label: 'status/awaiting-release' }]);
    assert.ok(!state.labels['owner/repo#42'].includes('status/awaiting-release'));
  });

  it('is idempotent — a second run for an already-released issue does not relabel', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter({
      initialLabels: { 'owner/repo#42': ['status/released'] },
    });

    const result = await applyReleaseTransition(config, adapter, makeReleaseEvent());

    assert.deepEqual(result.issues, [{ repo: 'owner/repo', number: 42, labeled: false, closed: true }]);
    assert.equal(state.labelCalls.length, 0);
    // close_item_completed is still called — idempotent on GitHub's side.
    assert.equal(state.closeCalls.length, 1);
  });

  it('honors an in-scope cross-repo owner/repo#N reference in the release body', async () => {
    const config = makeConfig({ source: { repos: ['owner/repo', 'other-org/other-repo'], org: null } });
    const { adapter, state } = makeFakeAdapter();

    const event = makeReleaseEvent({ body: 'Fixes other-org/other-repo#99' });
    const result = await applyReleaseTransition(config, adapter, event);

    assert.deepEqual(result.issues, [{ repo: 'other-org/other-repo', number: 99, labeled: true, closed: true }]);
    assert.deepEqual(state.labels['other-org/other-repo#99'], ['status/released']);
  });

  it('drops an out-of-scope cross-repo reference — confused-deputy guard (BOBBIE review 4629660561)', async () => {
    // Default makeConfig() watch scope is exactly "owner/repo"; a release body
    // for that repo referencing a DIFFERENT, unconfigured repo must not drive
    // any label/close call against it — the release body is publisher-
    // controlled, not operator-controlled trust input.
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter();

    const event = makeReleaseEvent({ body: 'Fixes some-other-org/some-other-repo#1' });
    const result = await applyReleaseTransition(config, adapter, event);

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.labelCalls.length, 0);
    assert.equal(state.closeCalls.length, 0);
    assert.equal(state.labels['some-other-org/some-other-repo#1'], undefined);
  });

  it('drops an out-of-scope SAME-repo-shaped ref when the watch scope is narrower still', async () => {
    // Even a same-repo bare #N ref must respect the watch scope: if the
    // operator's config does not include the release's own repo, nothing
    // should be actioned (defense in depth against a misconfigured scope).
    const config = makeConfig({ source: { repos: ['some-other/repo'], org: null } });
    const { adapter, state } = makeFakeAdapter();

    const result = await applyReleaseTransition(config, adapter, makeReleaseEvent());

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.labelCalls.length, 0);
    assert.equal(state.closeCalls.length, 0);
  });

  it('honors cross-repo refs under an org wildcard scope when the ref owner matches the org', async () => {
    const config = makeConfig({ source: { repos: ['*'], org: 'owner' } });
    const { adapter, state } = makeFakeAdapter();

    const event = makeReleaseEvent({ body: 'Fixes owner/another-repo#5' });
    const result = await applyReleaseTransition(config, adapter, event);

    assert.deepEqual(result.issues, [{ repo: 'owner/another-repo', number: 5, labeled: true, closed: true }]);
    assert.deepEqual(state.labels['owner/another-repo#5'], ['status/released']);
  });

  it('drops cross-repo refs under an org wildcard scope when the ref owner does not match the org', async () => {
    const config = makeConfig({ source: { repos: ['*'], org: 'owner' } });
    const { adapter, state } = makeFakeAdapter();

    const event = makeReleaseEvent({ body: 'Fixes attacker-org/evil-repo#1' });
    const result = await applyReleaseTransition(config, adapter, event);

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.labelCalls.length, 0);
  });

  it('is a no-op for an event that is not type=release', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter();

    const result = await applyReleaseTransition(config, adapter, makeMergedPrEvent());

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.labelCalls.length, 0);
  });

  it('is a no-op when the release body has no closing-keyword references', async () => {
    const config = makeConfig();
    const { adapter, state } = makeFakeAdapter();

    const event = makeReleaseEvent({ body: 'Just a changelog, no issue refs.' });
    const result = await applyReleaseTransition(config, adapter, event);

    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, []);
    assert.equal(state.closeCalls.length, 0);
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
    const { github, cycle } = setup({ pulls: [rawPr(1, ago(2))], releases: [rawRelease(5, ago(1), 'Closes #1001')] });
    github.onClosingIssues = () => [{ message: 'boom' }, 500];
    const state = createLifecycleBackoffState();
    await cycle(state);
    assert.deepEqual(github.labelled, ['status/released']);

    github.onClosingIssues = null;
    later(61_000);
    await cycle(state);

    assert.deepEqual(github.labelled, ['status/released', 'status/awaiting-release', 'status/released']);
  });

  it('AC6: routes a done release again once its notes name another issue', async () => {
    quiet();
    const published = ago(1);
    const { github, cycle } = setup({ releases: [rawRelease(5, published, 'Closes #42')] });
    const state = createLifecycleBackoffState();
    await cycle(state);

    github.releases = [rawRelease(5, published, 'Closes #42\nFixes #43')];
    const edited = await cycle(state);
    const after = await cycle(state);

    assert.deepEqual([edited.releases, after.releases, github.counts.close], [1, 0, 3]);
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
