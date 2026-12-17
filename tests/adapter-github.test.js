/**
 * Tests for src/adapters/github.js
 *
 * Uses Node's built-in test runner (node:test) and overrides globalThis.fetch
 * to avoid real network calls.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';

import {
  list_events,
  post_comment,
  list_comments,
  close_item,
  close_item_completed,
  request_changes,
  approve_pr,
  label_item,
  unlabel_item,
  get_item_labels,
  get_pr_closing_issues,
  parse_closing_keyword_refs,
  is_repo_in_watch_scope,
  get_default_branch,
  list_merged_prs,
  list_releases,
  list_lifecycle_events,
  list_open_prs,
  list_issues_by_label,
  _resolve_token,
  _unescape_pem_newlines,
  AdapterError,
} from '../src/adapters/github.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal raw GitHub issue payload.
 */
function makeRawIssue(overrides = {}) {
  return {
    number: 42,
    title: 'Test issue',
    body: 'Issue body',
    html_url: 'https://github.com/example/repo/issues/42',
    state: 'open',
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    node_id: 'I_123',
    draft: false,
    labels: [{ name: 'bug' }],
    user: { login: 'alice', type: 'User' },
    pull_request: undefined,
    ...overrides,
  };
}

/**
 * Build a minimal raw GitHub PR payload (has a pull_request key).
 */
function makeRawPr(overrides = {}) {
  return makeRawIssue({
    number: 7,
    title: 'Test PR',
    html_url: 'https://github.com/example/repo/pull/7',
    pull_request: { merged_at: null },
    head: { ref: 'feat/thing' },
    base: { ref: 'main' },
    ...overrides,
  });
}

/**
 * Build a minimal config object that mirrors what loader.js produces.
 */
function makeConfig(overrides = {}) {
  const token = '_token' in overrides ? overrides._token : 'ghp_testtoken';
  delete overrides._token;

  return {
    source: {
      adapter: 'github',
      org: null,
      repos: ['example/repo'],
      poll_interval_seconds: 60,
      allow_bot_logins: [],
      ...((overrides.source) ?? {}),
    },
    github_token: () => token,
    ...overrides,
  };
}

/**
 * Build a mock Response-like object for use as a globalThis.fetch override.
 *
 * @param {number} status
 * @param {object|Array} body
 * @param {Record<string,string>} [headers]
 */
function mockResponse(status, body, headers = {}) {
  const defaultHeaders = {
    'X-RateLimit-Remaining': '999',
    'X-RateLimit-Reset': '0',
    ...headers,
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : String(status),
    headers: {
      get: (key) => defaultHeaders[key] ?? null,
    },
    json: async () => body,
  };
}

// ---------------------------------------------------------------------------
// Capture and restore globalThis.fetch between tests
// ---------------------------------------------------------------------------

let _originalFetch;

beforeEach(() => {
  _originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = _originalFetch;
});

// ---------------------------------------------------------------------------
// Test 1: list_events returns normalized events for a single repo
// ---------------------------------------------------------------------------

describe('list_events', () => {
  it('returns normalized events for a single repo', async () => {
    const rawIssue = makeRawIssue();
    const rawPr = makeRawPr();

    globalThis.fetch = async () => mockResponse(200, [rawIssue, rawPr]);

    const config = makeConfig();
    const events = await list_events(config, '2024-01-01T00:00:00Z');

    assert.equal(events.length, 2);

    const issue = events.find((e) => e.type === 'issue');
    assert.ok(issue, 'expected an issue event');
    assert.equal(issue.id, 'example/repo#42');
    assert.equal(issue.type, 'issue');
    assert.equal(issue.title, 'Test issue');
    assert.equal(issue.body, 'Issue body');
    assert.equal(issue.author, 'alice');
    assert.equal(issue.source, 'github');
    assert.equal(issue.repo, 'example/repo');
    assert.equal(issue.number, 42);
    assert.equal(issue.metadata.draft, false);
    assert.equal(issue.metadata.merged, false);
    assert.deepEqual(issue.metadata.labels, ['bug']);

    const pr = events.find((e) => e.type === 'pr');
    assert.ok(pr, 'expected a pr event');
    assert.equal(pr.id, 'example/repo#7');
    assert.equal(pr.type, 'pr');
    assert.equal(pr.metadata.head_ref, 'feat/thing');
    assert.equal(pr.metadata.base_ref, 'main');
  });

  for (const row of [
    { name: 'keeps the raw comments count as comment_count', raw: { comments: 3 }, expect: 3 },
    { name: 'keeps a zero comments count as 0, not absent', raw: { comments: 0 }, expect: 0 },
    { name: 'leaves comment_count absent when the payload has no comments field', raw: {}, expect: undefined },
  ]) {
    it(`list_events ${row.name}`, async () => {
      globalThis.fetch = async () => mockResponse(200, [makeRawIssue(row.raw)]);
      const [event] = await list_events(makeConfig(), '2024-01-01T00:00:00Z');
      assert.equal(event.comment_count, row.expect);
      assert.equal('comment_count' in event, row.expect !== undefined);
    });
  }

  // -------------------------------------------------------------------------
  // Test 2: bot events are filtered out
  // -------------------------------------------------------------------------

  it('filters out bot events (sender.type===Bot and login ending [bot])', async () => {
    const human = makeRawIssue({ number: 1, user: { login: 'alice', type: 'User' } });
    const botByType = makeRawIssue({
      number: 2,
      user: { login: 'dependabot', type: 'Bot' },
    });
    const botByLogin = makeRawIssue({
      number: 3,
      user: { login: 'renovate[bot]', type: 'User' },
    });

    globalThis.fetch = async () => mockResponse(200, [human, botByType, botByLogin]);

    const config = makeConfig();
    const events = await list_events(config, '2024-01-01T00:00:00Z');

    assert.equal(events.length, 1, 'only the human event should pass through');
    assert.equal(events[0].author, 'alice');
  });

  // -------------------------------------------------------------------------
  // Test 3: 304 response returns cached events (ETag hit)
  // -------------------------------------------------------------------------

  it('returns cached events on 304 (ETag hit)', async () => {
    const rawIssue = makeRawIssue();
    let callCount = 0;

    globalThis.fetch = async (url, opts) => {
      callCount++;
      if (callCount === 1) {
        // First call: return data with ETag
        return mockResponse(200, [rawIssue], { ETag: '"abc123"', 'X-RateLimit-Remaining': '999' });
      }
      // Second call: 304 Not Modified
      assert.ok(
        opts?.headers?.['If-None-Match'],
        'second call should send If-None-Match header',
      );
      return { ok: false, status: 304, headers: { get: () => null } };
    };

    const config = makeConfig();
    const since = '2024-01-01T00:00:00Z';

    // First call — populate cache
    const first = await list_events(config, since);
    assert.equal(first.length, 1);

    // Second call — should hit 304 and return cached data
    const second = await list_events(config, since);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, 'example/repo#42');
    assert.equal(callCount, 2);
  });

  // -------------------------------------------------------------------------
  // Test 4: 401 returns empty array and logs warning (does not throw)
  // -------------------------------------------------------------------------

  it('returns empty array on 401 (does not throw)', async () => {
    globalThis.fetch = async () => mockResponse(401, { message: 'Bad credentials' });

    const config = makeConfig();
    const events = await list_events(config, '2024-01-01T00:00:00Z');

    assert.deepEqual(events, []);
  });

  // -------------------------------------------------------------------------
  // Test 5: Non-2xx on a single repo returns empty array (does not throw)
  // -------------------------------------------------------------------------

  it('returns empty array for a repo that returns non-2xx (not 401)', async () => {
    globalThis.fetch = async () => mockResponse(500, { message: 'Internal Server Error' });

    const config = makeConfig();
    const events = await list_events(config, '2024-01-01T00:00:00Z');

    assert.deepEqual(events, []);
  });

  // -------------------------------------------------------------------------
  // Per-author cap: author is dropped after hitting the configured limit
  // -------------------------------------------------------------------------

  it('caps events per author at max_events_per_author_per_poll', async () => {
    // Build 5 issues from 'spammer' and 1 from 'normal'
    const spamIssues = Array.from({ length: 5 }, (_, i) =>
      makeRawIssue({
        number: 100 + i,
        user: { login: 'spammer', type: 'User' },
        author_association: 'NONE',
      }),
    );
    const normalIssue = makeRawIssue({
      number: 200,
      user: { login: 'normal', type: 'User' },
      author_association: 'NONE',
    });

    globalThis.fetch = async () => mockResponse(200, [...spamIssues, normalIssue]);

    // Cap at 3 for 'spammer'; 'normal' is well under the cap.
    const config = makeConfig({
      source: {
        adapter: 'github',
        org: null,
        repos: ['example/repo'],
        allow_bot_logins: [],
        watch_associations: ['NONE'],
        ignore_logins: [],
        watch_logins: [],
        max_events_per_author_per_poll: 3,
      },
    });

    const events = await list_events(config, '2024-01-01T00:00:00Z');
    const spammerEvents = events.filter((e) => e.author === 'spammer');
    const normalEvents = events.filter((e) => e.author === 'normal');

    assert.equal(spammerEvents.length, 3, 'only 3 spammer events should pass through');
    assert.equal(normalEvents.length, 1, 'normal event should always pass through');
    assert.equal(events.length, 4);
  });

  // -------------------------------------------------------------------------
  // Per-author cap: disabled when set to 0
  // -------------------------------------------------------------------------

  it('does not cap events when max_events_per_author_per_poll is 0', async () => {
    // Build 10 issues all from the same author
    const manyIssues = Array.from({ length: 10 }, (_, i) =>
      makeRawIssue({
        number: 300 + i,
        user: { login: 'prolific', type: 'User' },
        author_association: 'NONE',
      }),
    );

    globalThis.fetch = async () => mockResponse(200, manyIssues);

    const config = makeConfig({
      source: {
        adapter: 'github',
        org: null,
        repos: ['example/repo'],
        allow_bot_logins: [],
        watch_associations: ['NONE'],
        ignore_logins: [],
        watch_logins: [],
        max_events_per_author_per_poll: 0,
      },
    });

    const events = await list_events(config, '2024-01-01T00:00:00Z');
    assert.equal(events.length, 10, 'all events pass through when cap is 0');
  });

  // -------------------------------------------------------------------------
  // Post-filter repo cap: single author with many issues hits repo cap, not author cap
  // -------------------------------------------------------------------------

  it('single-author flood hits max_events_per_repo_per_poll before author cap', async () => {
    // 150 issues from one author, repo cap=50, author cap=200 (higher than repo cap).
    // Expect exactly 50 events — capped by the repo limit, not the author limit.
    // Issues are spread across two pages to verify pagination is working.
    const page1Issues = Array.from({ length: 100 }, (_, i) =>
      makeRawIssue({
        number: 1000 + i,
        user: { login: 'attacker', type: 'User' },
        author_association: 'NONE',
      }),
    );
    const page2Issues = Array.from({ length: 50 }, (_, i) =>
      makeRawIssue({
        number: 1100 + i,
        user: { login: 'attacker', type: 'User' },
        author_association: 'NONE',
      }),
    );

    const page2Url = 'https://api.github.com/repos/example/repo/issues?state=open&page=2';

    globalThis.fetch = async (url) => {
      if (url.includes('page=2') || url === page2Url) {
        return mockResponse(200, page2Issues);
      }
      // Page 1: return 100 items and a Link: rel="next" header
      return mockResponse(200, page1Issues, {
        Link: `<${page2Url}>; rel="next"`,
      });
    };

    const config = makeConfig({
      source: {
        adapter: 'github',
        org: null,
        repos: ['example/repo'],
        allow_bot_logins: [],
        watch_associations: ['NONE'],
        ignore_logins: [],
        watch_logins: [],
        max_events_per_author_per_poll: 200,
        max_events_per_repo_per_poll: 50,
      },
    });

    const events = await list_events(config, '2024-01-01T00:00:00Z');
    assert.equal(
      events.length,
      50,
      'repo cap (50) should stop pagination before author cap (200) is reached',
    );
    assert.ok(
      events.every((e) => e.author === 'attacker'),
      'all events should be from the flood author',
    );
  });

  // -------------------------------------------------------------------------
  // Post-filter repo cap: two authors, both hit author cap, repo cap not reached
  // -------------------------------------------------------------------------

  it('two authors each hit author cap independently; repo cap is not the limiting factor', async () => {
    // Two authors each with 30 issues, author cap=20, repo cap=200.
    // Expected: 20 from alice + 20 from bob = 40 total.
    // The repo cap (200) is not hit; the author cap (20) is the binding constraint.
    const aliceIssues = Array.from({ length: 30 }, (_, i) =>
      makeRawIssue({
        number: 2000 + i,
        user: { login: 'alice', type: 'User' },
        author_association: 'NONE',
      }),
    );
    const bobIssues = Array.from({ length: 30 }, (_, i) =>
      makeRawIssue({
        number: 2100 + i,
        user: { login: 'bob', type: 'User' },
        author_association: 'NONE',
      }),
    );

    // All 60 items fit on one page (< 100), so no pagination is needed.
    globalThis.fetch = async () => mockResponse(200, [...aliceIssues, ...bobIssues]);

    const config = makeConfig({
      source: {
        adapter: 'github',
        org: null,
        repos: ['example/repo'],
        allow_bot_logins: [],
        watch_associations: ['NONE'],
        ignore_logins: [],
        watch_logins: [],
        max_events_per_author_per_poll: 20,
        max_events_per_repo_per_poll: 200,
      },
    });

    const events = await list_events(config, '2024-01-01T00:00:00Z');
    const aliceEvents = events.filter((e) => e.author === 'alice');
    const bobEvents = events.filter((e) => e.author === 'bob');

    assert.equal(aliceEvents.length, 20, 'alice capped at 20 by author cap');
    assert.equal(bobEvents.length, 20, 'bob capped at 20 by author cap');
    assert.equal(events.length, 40, 'total should be 40 (20+20), not 50 or 60');
  });

  // -------------------------------------------------------------------------
  // Test 5b: repos=['*'] without org throws AdapterError
  // -------------------------------------------------------------------------

  it("throws AdapterError when repos=['*'] and no org is set", async () => {
    const config = makeConfig({ source: { repos: ['*'], org: null, allow_bot_logins: [] } });

    await assert.rejects(
      () => list_events(config, '2024-01-01T00:00:00Z'),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.ok(err.message.includes('org'));
        return true;
      },
    );
  });

  // -------------------------------------------------------------------------
  // since validation: malformed string is rejected
  // -------------------------------------------------------------------------

  it('throws AdapterError with code invalid_since for a malformed since value', async () => {
    const config = makeConfig();

    await assert.rejects(
      () => list_events(config, 'yesterday'),
      (err) => {
        assert.ok(err instanceof AdapterError, 'should be AdapterError');
        assert.equal(err.code, 'invalid_since');
        return true;
      },
    );
  });

  // -------------------------------------------------------------------------
  // since validation: a valid ISO 8601 timestamp passes without throwing
  // -------------------------------------------------------------------------

  it('does not throw for a well-formed ISO 8601 since value', async () => {
    globalThis.fetch = async () => mockResponse(200, []);

    const config = makeConfig();
    // Should resolve without error; the adapter returns an empty array.
    const events = await list_events(config, '2024-06-01T12:00:00Z');
    assert.deepEqual(events, []);
  });
});

// ---------------------------------------------------------------------------
// Test 6: post_comment calls correct endpoint with body
// ---------------------------------------------------------------------------

describe('post_comment', () => {
  it('calls the correct endpoint with the supplied body', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(201, { html_url: 'https://github.com/example/repo/issues/42#issuecomment-1' });
    };

    const config = makeConfig();
    const event = {
      type: 'issue',
      repo: 'example/repo',
      number: 42,
    };

    const commentUrl = await post_comment(config, event, 'Thanks for the report!');

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/issues/42/comments',
    );
    assert.equal(capturedBody.body, 'Thanks for the report!');
    assert.equal(
      commentUrl,
      'https://github.com/example/repo/issues/42#issuecomment-1',
    );
  });
});

// ---------------------------------------------------------------------------
// Tests 7 & 8: close_item
// ---------------------------------------------------------------------------

describe('close_item', () => {
  it('closes an issue with state=closed and state_reason=not_planned', async () => {
    let capturedUrl;
    let capturedBody;
    let capturedMethod;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      capturedMethod = opts.method;
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await close_item(config, event);

    assert.equal(capturedMethod, 'PATCH');
    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/issues/42',
    );
    assert.equal(capturedBody.state, 'closed');
    assert.equal(capturedBody.state_reason, 'not_planned');
  });

  it('closes a PR via the pulls endpoint', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7 };

    await close_item(config, event);

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/pulls/7',
    );
    assert.equal(capturedBody.state, 'closed');
    assert.equal(capturedBody.state_reason, undefined);
  });
});

// ---------------------------------------------------------------------------
// close_item_completed (T6, lr-d557)
// ---------------------------------------------------------------------------

describe('close_item_completed', () => {
  it('closes an issue with state=closed and state_reason=completed', async () => {
    let capturedUrl;
    let capturedBody;
    let capturedMethod;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      capturedMethod = opts.method;
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    await close_item_completed(config, event);

    assert.equal(capturedMethod, 'PATCH');
    assert.equal(capturedUrl, 'https://api.github.com/repos/example/repo/issues/42');
    assert.equal(capturedBody.state, 'closed');
    assert.equal(capturedBody.state_reason, 'completed');
  });

  it('throws AdapterError on a non-2xx response', async () => {
    globalThis.fetch = async () => mockResponse(500, { message: 'boom' });

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    await assert.rejects(() => close_item_completed(config, event), AdapterError);
  });
});

// ---------------------------------------------------------------------------
// Test 9: request_changes on issue throws AdapterError
// ---------------------------------------------------------------------------

describe('request_changes', () => {
  it('throws AdapterError when called on an issue', async () => {
    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await assert.rejects(
      () => request_changes(config, event, 'Please fix X'),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.ok(err.message.includes("type='issue'"));
        return true;
      },
    );
  });

  it('calls the reviews endpoint for a PR', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7 };

    await request_changes(config, event, 'Needs work');

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/pulls/7/reviews',
    );
    assert.equal(capturedBody.event, 'REQUEST_CHANGES');
    assert.equal(capturedBody.body, 'Needs work');
  });
});

// ---------------------------------------------------------------------------
// Test 10: approve_pr calls correct review endpoint
// ---------------------------------------------------------------------------

describe('approve_pr', () => {
  it('calls the reviews endpoint with APPROVE for a PR', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7 };

    await approve_pr(config, event);

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/pulls/7/reviews',
    );
    assert.equal(capturedBody.event, 'APPROVE');
  });

  it('throws AdapterError when called on an issue', async () => {
    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await assert.rejects(
      () => approve_pr(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// label_item
// ---------------------------------------------------------------------------

describe('label_item', () => {
  it('calls the labels endpoint with the supplied labels', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(200, []);
    };

    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await label_item(config, event, ['triage', 'needs-info']);

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/issues/42/labels',
    );
    assert.deepEqual(capturedBody.labels, ['triage', 'needs-info']);
  });
});

// ---------------------------------------------------------------------------
// unlabel_item
// ---------------------------------------------------------------------------

describe('unlabel_item', () => {
  it('calls DELETE on the per-label endpoint', async () => {
    let capturedUrl;
    let capturedMethod;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedMethod = opts.method;
      return mockResponse(200, {});
    };

    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await unlabel_item(config, event, 'status/needs-triage');

    assert.equal(capturedMethod, 'DELETE');
    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/issues/42/labels/status%2Fneeds-triage',
    );
  });

  it('treats a 404 (label not applied) as a no-op success', async () => {
    globalThis.fetch = async () => mockResponse(404, { message: 'Label does not exist' });

    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    // Should resolve without throwing.
    await unlabel_item(config, event, 'status/accepted');
  });

  it('throws AdapterError on a non-404 failure', async () => {
    globalThis.fetch = async () => mockResponse(500, { message: 'Internal Server Error' });

    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42 };

    await assert.rejects(
      () => unlabel_item(config, event, 'status/accepted'),
      (err) => {
        assert.ok(err instanceof AdapterError);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// list_comments (T3, lr-f848 — release-notify idempotency scan)
// ---------------------------------------------------------------------------

describe('list_comments', () => {
  it('returns raw comment objects from the comments endpoint', async () => {
    let capturedUrl;
    const rawComments = [
      { id: 1, body: 'first comment', user: { login: 'alice' } },
      { id: 2, body: 'second comment', user: { login: 'clagentic-triage[bot]' } },
    ];

    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return mockResponse(200, rawComments);
    };

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    const comments = await list_comments(config, event);

    assert.equal(
      capturedUrl,
      'https://api.github.com/repos/example/repo/issues/42/comments?per_page=100',
    );
    assert.deepEqual(comments, rawComments);
  });

  it('throws AdapterError on a non-2xx response', async () => {
    globalThis.fetch = async () => mockResponse(500, { message: 'Internal Server Error' });

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    await assert.rejects(
      () => list_comments(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// get_item_labels (T3, lr-f848 — fresh label state for enforceSingleStatus)
// ---------------------------------------------------------------------------

describe('get_item_labels', () => {
  it('returns the current label names for an issue', async () => {
    let capturedUrl;
    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return mockResponse(200, { labels: [{ name: 'status/awaiting-release' }, { name: 'kind/feature' }] });
    };

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    const labels = await get_item_labels(config, event);

    assert.equal(capturedUrl, 'https://api.github.com/repos/example/repo/issues/42');
    assert.deepEqual(labels, ['status/awaiting-release', 'kind/feature']);
  });

  it('accepts plain-string labels (not just {name} objects)', async () => {
    globalThis.fetch = async () => mockResponse(200, { labels: ['bug', 'p1'] });

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    const labels = await get_item_labels(config, event);
    assert.deepEqual(labels, ['bug', 'p1']);
  });

  it('throws AdapterError on a non-2xx response', async () => {
    globalThis.fetch = async () => mockResponse(404, { message: 'Not Found' });

    const config = makeConfig();
    const event = { repo: 'example/repo', number: 42 };

    await assert.rejects(
      () => get_item_labels(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// parse_closing_keyword_refs (T5, lr-6857)
// ---------------------------------------------------------------------------

describe('parse_closing_keyword_refs', () => {
  it('detects a cross-repo owner/repo#N closing-keyword reference', () => {
    const body = 'This closes example/other-repo#99 once merged.';
    const { sameRepoRefs, crossRepoRefs } = parse_closing_keyword_refs(body, 'example/repo');

    assert.deepEqual(crossRepoRefs, [{ owner: 'example', repo: 'other-repo', number: 99 }]);
    assert.deepEqual(sameRepoRefs, []);
  });

  it('detects a bare same-repo #N closing-keyword reference', () => {
    const body = 'Fixes #12 and resolves #34.';
    const { sameRepoRefs, crossRepoRefs } = parse_closing_keyword_refs(body, 'example/repo');

    assert.deepEqual(sameRepoRefs, [
      { owner: 'example', repo: 'repo', number: 12 },
      { owner: 'example', repo: 'repo', number: 34 },
    ]);
    assert.deepEqual(crossRepoRefs, []);
  });

  it('separates same-repo and cross-repo refs when both appear in one body', () => {
    const body = 'Fixed #5. Also fixes other-org/other-repo#7 and closed #8.';
    const { sameRepoRefs, crossRepoRefs } = parse_closing_keyword_refs(body, 'example/repo');

    assert.deepEqual(sameRepoRefs, [
      { owner: 'example', repo: 'repo', number: 5 },
      { owner: 'example', repo: 'repo', number: 8 },
    ]);
    assert.deepEqual(crossRepoRefs, [{ owner: 'other-org', repo: 'other-repo', number: 7 }]);
  });

  it('ignores non-keyword issue mentions (e.g. "see #5")', () => {
    const body = 'See #5 for background; related to example/other#6.';
    const { sameRepoRefs, crossRepoRefs } = parse_closing_keyword_refs(body, 'example/repo');

    assert.deepEqual(sameRepoRefs, []);
    assert.deepEqual(crossRepoRefs, []);
  });

  it('returns empty arrays for an empty or missing body', () => {
    assert.deepEqual(parse_closing_keyword_refs('', 'example/repo'), {
      sameRepoRefs: [],
      crossRepoRefs: [],
    });
    assert.deepEqual(parse_closing_keyword_refs(undefined, 'example/repo'), {
      sameRepoRefs: [],
      crossRepoRefs: [],
    });
  });
});

// ---------------------------------------------------------------------------
// is_repo_in_watch_scope (lr-d557 BOBBIE remediation, review 4629660561)
// ---------------------------------------------------------------------------

describe('is_repo_in_watch_scope', () => {
  it('returns true for a repo in an explicit repos list', () => {
    const config = { source: { repos: ['example/repo', 'other-org/other-repo'], org: null } };
    assert.equal(is_repo_in_watch_scope(config, 'other-org/other-repo'), true);
  });

  it('returns false for a repo NOT in an explicit repos list', () => {
    const config = { source: { repos: ['example/repo'], org: null } };
    assert.equal(is_repo_in_watch_scope(config, 'attacker-org/evil-repo'), false);
  });

  it('qualifies unqualified explicit repo entries with source.org, mirroring _resolveRepos', () => {
    const config = { source: { repos: ['repo'], org: 'example' } };
    assert.equal(is_repo_in_watch_scope(config, 'example/repo'), true);
    assert.equal(is_repo_in_watch_scope(config, 'other-org/repo'), false);
  });

  it('returns true for any repo owned by source.org under the repos=["*"] wildcard', () => {
    const config = { source: { repos: ['*'], org: 'example' } };
    assert.equal(is_repo_in_watch_scope(config, 'example/repo'), true);
    assert.equal(is_repo_in_watch_scope(config, 'example/another-repo'), true);
  });

  it('returns false for a different owner under the repos=["*"] wildcard', () => {
    const config = { source: { repos: ['*'], org: 'example' } };
    assert.equal(is_repo_in_watch_scope(config, 'attacker-org/evil-repo'), false);
  });

  it('fails closed (returns false) when repos=["*"] and no org is configured', () => {
    const config = { source: { repos: ['*'], org: null } };
    assert.equal(is_repo_in_watch_scope(config, 'anything/anything'), false);
  });

  it('defaults to the fail-closed wildcard behavior when source is entirely absent', () => {
    assert.equal(is_repo_in_watch_scope({}, 'anything/anything'), false);
  });
});

// ---------------------------------------------------------------------------
// get_pr_closing_issues (T5, lr-6857)
// ---------------------------------------------------------------------------

describe('get_pr_closing_issues', () => {
  it('returns the same-repo closing set from GraphQL closingIssuesReferences', async () => {
    let capturedUrl;
    let capturedBody;

    globalThis.fetch = async (url, opts) => {
      capturedUrl = url;
      capturedBody = JSON.parse(opts.body);
      return mockResponse(200, {
        data: {
          repository: {
            pullRequest: {
              closingIssuesReferences: {
                nodes: [
                  {
                    number: 42,
                    title: 'Some bug',
                    url: 'https://github.com/example/repo/issues/42',
                    state: 'OPEN',
                    repository: { owner: { login: 'example' }, name: 'repo' },
                  },
                ],
              },
            },
          },
        },
      });
    };

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: 'Fixes #42.' };

    const result = await get_pr_closing_issues(config, event);

    assert.equal(capturedUrl, 'https://api.github.com/graphql');
    assert.deepEqual(capturedBody.variables, { owner: 'example', name: 'repo', number: 7 });
    assert.deepEqual(result.closingIssues, [
      {
        owner: 'example',
        repo: 'repo',
        number: 42,
        title: 'Some bug',
        url: 'https://github.com/example/repo/issues/42',
        state: 'OPEN',
      },
    ]);
    assert.deepEqual(result.crossRepoRefs, []);
  });

  it('surfaces cross-repo body-parse refs separately from the GraphQL same-repo set', async () => {
    globalThis.fetch = async () =>
      mockResponse(200, {
        data: {
          repository: {
            pullRequest: {
              closingIssuesReferences: {
                nodes: [
                  {
                    number: 10,
                    title: 'Same repo issue',
                    url: 'https://github.com/example/repo/issues/10',
                    state: 'OPEN',
                    repository: { owner: { login: 'example' }, name: 'repo' },
                  },
                ],
              },
            },
          },
        },
      });

    const config = makeConfig();
    const event = {
      type: 'pr',
      repo: 'example/repo',
      number: 7,
      body: 'Fixes #10. Also fixes example/other-repo#99 (link only, does not close).',
    };

    const result = await get_pr_closing_issues(config, event);

    assert.equal(result.closingIssues.length, 1);
    assert.equal(result.closingIssues[0].number, 10);
    assert.deepEqual(result.crossRepoRefs, [{ owner: 'example', repo: 'other-repo', number: 99 }]);
  });

  it('throws AdapterError when called on an issue', async () => {
    const config = makeConfig();
    const event = { type: 'issue', repo: 'example/repo', number: 42, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.ok(err.message.includes("type='issue'"));
        return true;
      },
    );
  });

  it('throws AdapterError with code auth_failure on HTTP 401', async () => {
    globalThis.fetch = async () => mockResponse(401, { message: 'Bad credentials' });

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'auth_failure');
        return true;
      },
    );
  });

  it('throws AdapterError with code auth_failure on a GraphQL-level UNAUTHORIZED error', async () => {
    globalThis.fetch = async () =>
      mockResponse(200, {
        errors: [{ type: 'UNAUTHORIZED', message: 'Bad credentials' }],
      });

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'auth_failure');
        return true;
      },
    );
  });

  // lr-b3a052: get_pr_closing_issues previously had zero rate-limit awareness
  // — a GraphQL rate-limit rejection surfaced as a generic, undifferentiated
  // AdapterError, indistinguishable from any other failure, so callers had no
  // way to back off instead of retrying next cycle.
  it('throws AdapterError with code rate_limited on a GraphQL-level RATE_LIMITED error, with a Retry-After hint', async () => {
    globalThis.fetch = async () =>
      mockResponse(
        200,
        { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for installation ID 139384088.' }] },
        { 'Retry-After': '45' },
      );

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'rate_limited');
        assert.ok(err.message.includes('Retry-After: 45s'));
        return true;
      },
    );
  });

  it('throws AdapterError with code rate_limited on a GraphQL error message containing "rate limit" without a RATE_LIMITED type', async () => {
    globalThis.fetch = async () =>
      mockResponse(200, {
        errors: [{ message: 'API rate limit already exceeded for installation ID 139384088.' }],
      });

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'rate_limited');
        return true;
      },
    );
  });

  it('throws AdapterError with code rate_limited on an HTTP 403 with an X-RateLimit-Reset header', async () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 120;
    globalThis.fetch = async () =>
      mockResponse(403, { message: 'API rate limit exceeded' }, { 'X-RateLimit-Reset': String(resetEpoch) });

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'rate_limited');
        assert.ok(err.message.includes('resets in'));
        return true;
      },
    );
  });

  it('throws AdapterError with code rate_limited on an HTTP 429', async () => {
    globalThis.fetch = async () => mockResponse(429, { message: 'Too Many Requests' });

    const config = makeConfig();
    const event = { type: 'pr', repo: 'example/repo', number: 7, body: '' };

    await assert.rejects(
      () => get_pr_closing_issues(config, event),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'rate_limited');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// get_default_branch (T6, lr-d557)
// ---------------------------------------------------------------------------

describe('get_default_branch', () => {
  it('returns the repo default_branch field', async () => {
    let capturedUrl;
    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return mockResponse(200, { default_branch: 'main' });
    };

    const config = makeConfig();
    const result = await get_default_branch(config, 'example/repo');

    assert.equal(capturedUrl, 'https://api.github.com/repos/example/repo');
    assert.equal(result, 'main');
  });

  it('returns null on a non-2xx response (does not throw)', async () => {
    globalThis.fetch = async () => mockResponse(404, { message: 'Not Found' });

    const config = makeConfig();
    const result = await get_default_branch(config, 'example/repo');

    assert.equal(result, null);
  });
});

// ---------------------------------------------------------------------------
// list_merged_prs (T6, lr-d557)
// ---------------------------------------------------------------------------

describe('list_merged_prs', () => {
  it('returns only merged PRs, normalized with default_branch populated', async () => {
    const mergedPr = makeRawPr({
      number: 7,
      merged_at: '2026-07-04T00:00:00Z',
      pull_request: { merged_at: '2026-07-04T00:00:00Z' },
      base: { ref: 'main' },
    });
    const unmergedClosedPr = makeRawPr({
      number: 8,
      merged_at: null,
      pull_request: { merged_at: null },
    });

    globalThis.fetch = async (url) => {
      if (url.includes('/repos/example/repo/pulls')) {
        return mockResponse(200, [mergedPr, unmergedClosedPr]);
      }
      // get_default_branch call
      return mockResponse(200, { default_branch: 'main' });
    };

    const config = makeConfig();
    const events = await list_merged_prs(config, 'example/repo');

    assert.equal(events.length, 1);
    assert.equal(events[0].number, 7);
    assert.equal(events[0].type, 'pr');
    assert.equal(events[0].metadata.merged, true);
    assert.equal(events[0].metadata.base_ref, 'main');
    assert.equal(events[0].metadata.default_branch, 'main');
  });

  it('returns empty array when no token is configured', async () => {
    globalThis.fetch = async () => { throw new Error('unexpected network call without a token'); };
    const config = makeConfig({ _token: null });
    const events = await list_merged_prs(config, 'example/repo');
    assert.deepEqual(events, []);
  });

  it('returns empty array on auth failure (does not throw)', async () => {
    globalThis.fetch = async () => mockResponse(401, { message: 'Bad credentials' });

    const config = makeConfig();
    const events = await list_merged_prs(config, 'example/repo');
    assert.deepEqual(events, []);
  });
});

// ---------------------------------------------------------------------------
// list_releases (T6, lr-d557)
// ---------------------------------------------------------------------------

describe('list_releases', () => {
  it('returns published, non-draft releases normalized to type=release', async () => {
    const published = { id: 1, tag_name: 'v1.0.0', draft: false, prerelease: false, body: 'Closes #1' };
    const draft = { id: 2, tag_name: 'v1.1.0-draft', draft: true, prerelease: false, body: '' };

    globalThis.fetch = async () => mockResponse(200, [published, draft]);

    const config = makeConfig();
    const events = await list_releases(config, 'example/repo');

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'release');
    assert.equal(events[0].metadata.tag_name, 'v1.0.0');
  });

  it('returns empty array when no token is configured', async () => {
    globalThis.fetch = async () => { throw new Error('unexpected network call without a token'); };
    const config = makeConfig({ _token: null });
    const events = await list_releases(config, 'example/repo');
    assert.deepEqual(events, []);
  });
});

// ---------------------------------------------------------------------------
// list_open_prs (T10, lr-9e35)
// ---------------------------------------------------------------------------

describe('list_open_prs', () => {
  it('returns open PRs normalized with metadata.merged=false', async () => {
    const openPr = makeRawPr({ number: 9, merged_at: null, pull_request: { merged_at: null } });

    let capturedUrl;
    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return mockResponse(200, [openPr]);
    };

    const config = makeConfig();
    const events = await list_open_prs(config, 'example/repo');

    assert.ok(capturedUrl.includes('state=open'));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'pr');
    assert.equal(events[0].number, 9);
    assert.equal(events[0].metadata.merged, false);
  });

  it('returns empty array when no token is configured', async () => {
    globalThis.fetch = async () => { throw new Error('unexpected network call without a token'); };
    const config = makeConfig({ _token: null });
    const events = await list_open_prs(config, 'example/repo');
    assert.deepEqual(events, []);
  });

  it('returns empty array on auth failure (does not throw)', async () => {
    globalThis.fetch = async () => mockResponse(401, { message: 'Bad credentials' });

    const config = makeConfig();
    const events = await list_open_prs(config, 'example/repo');
    assert.deepEqual(events, []);
  });
});

// ---------------------------------------------------------------------------
// list_issues_by_label (T10, lr-9e35)
// ---------------------------------------------------------------------------

describe('list_issues_by_label', () => {
  it('returns open issues carrying the label, filtering out PRs', async () => {
    const issue = makeRawIssue({ number: 5, labels: [{ name: 'status/needs-info' }] });
    const prWithSameLabel = makeRawPr({ number: 6, labels: [{ name: 'status/needs-info' }] });

    let capturedUrl;
    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return mockResponse(200, [issue, prWithSameLabel]);
    };

    const config = makeConfig();
    const events = await list_issues_by_label(config, 'status/needs-info');

    assert.ok(capturedUrl.includes('labels=status%2Fneeds-info'));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'issue');
    assert.equal(events[0].number, 5);
  });

  it('aggregates across every resolved repo', async () => {
    globalThis.fetch = async (url) => {
      if (url.includes('/repos/example/repo/')) {
        return mockResponse(200, [makeRawIssue({ number: 1 })]);
      }
      return mockResponse(200, [makeRawIssue({ number: 2 })]);
    };

    const config = makeConfig({ source: { adapter: 'github', org: null, repos: ['example/repo', 'example/other'], allow_bot_logins: [] } });
    const events = await list_issues_by_label(config, 'status/needs-info');

    assert.equal(events.length, 2);
  });

  it('returns empty array when no token is configured', async () => {
    const config = makeConfig({ _token: null });
    const events = await list_issues_by_label(config, 'status/needs-info');
    assert.deepEqual(events, []);
  });
});

// ---------------------------------------------------------------------------
// list_lifecycle_events (T6, lr-d557)
// ---------------------------------------------------------------------------

describe('list_lifecycle_events', () => {
  it('aggregates merged PRs, releases, and open PRs across resolved repos', async () => {
    const mergedPr = makeRawPr({
      number: 7,
      merged_at: '2026-07-04T00:00:00Z',
      pull_request: { merged_at: '2026-07-04T00:00:00Z' },
      base: { ref: 'main' },
    });
    const release = { id: 1, tag_name: 'v1.0.0', draft: false, body: 'Closes #1' };
    const openPr = makeRawPr({
      number: 9,
      merged_at: null,
      pull_request: { merged_at: null },
      state: 'open',
    });

    globalThis.fetch = async (url) => {
      if (url.includes('state=closed') && url.includes('/pulls')) {
        return mockResponse(200, [mergedPr]);
      }
      if (url.includes('state=open') && url.includes('/pulls')) {
        return mockResponse(200, [openPr]);
      }
      if (url.includes('/releases')) {
        return mockResponse(200, [release]);
      }
      // get_default_branch
      return mockResponse(200, { default_branch: 'main' });
    };

    const config = makeConfig({ source: { adapter: 'github', org: null, repos: ['example/repo'], allow_bot_logins: [] } });
    const { mergedPrs, releases, openPrs } = await list_lifecycle_events(config);

    assert.equal(mergedPrs.length, 1);
    assert.equal(mergedPrs[0].number, 7);
    assert.equal(releases.length, 1);
    assert.equal(releases[0].metadata.tag_name, 'v1.0.0');
    assert.equal(openPrs.length, 1);
    assert.equal(openPrs[0].number, 9);
    assert.equal(openPrs[0].metadata.merged, false);
  });

  it('returns empty lists when no token is configured', async () => {
    const config = makeConfig({ _token: null });
    const result = await list_lifecycle_events(config);
    assert.deepEqual(result, { mergedPrs: [], releases: [], openPrs: [] });
  });

  it("throws AdapterError when repos=['*'] and no org is set", async () => {
    const config = makeConfig({ source: { repos: ['*'], org: null, allow_bot_logins: [] } });

    await assert.rejects(
      () => list_lifecycle_events(config),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.ok(err.message.includes('org'));
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// _unescape_pem_newlines / _resolve_token GitHub App private key resolution
// (lr-4f59b5 — systemd EnvironmentFile \n-escaping + file-path option)
// ---------------------------------------------------------------------------

describe('_unescape_pem_newlines', () => {
  it('converts literal \\n sequences to real newlines when no real newline is present', () => {
    const escaped = '-----BEGIN RSA PRIVATE KEY-----\\nabc123\\n-----END RSA PRIVATE KEY-----\\n';
    const result = _unescape_pem_newlines(escaped);
    assert.ok(result.includes('\n'), 'result should contain real newlines');
    assert.ok(!result.includes('\\n'), 'result should not contain literal backslash-n');
    assert.equal(
      result,
      '-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----\n',
    );
  });

  it('leaves a PEM with real newlines unchanged', () => {
    const real = '-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----\n';
    assert.equal(_unescape_pem_newlines(real), real);
  });

  it('leaves a plain string with neither real nor escaped newlines unchanged', () => {
    const plain = 'no-newlines-here';
    assert.equal(_unescape_pem_newlines(plain), plain);
  });
});

describe('_resolve_token — GitHub App private key precedence', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const REAL_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
  // Simulate the systemd EnvironmentFile failure mode: newlines flattened to
  // the literal two-character sequence \n.
  const ESCAPED_PEM = REAL_PEM.replace(/\n/g, '\\n');

  let _tmpDir;
  let _originalEnvKey;
  let _originalEnvKeyFile;

  beforeEach(async () => {
    _tmpDir = await mkdtemp(join(tmpdir(), 'clagentic-triage-test-'));
    _originalEnvKey = process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY;
    _originalEnvKeyFile = process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE;
    delete process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY;
    delete process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE;
  });

  afterEach(async () => {
    if (_originalEnvKey === undefined) {
      delete process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY;
    } else {
      process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY = _originalEnvKey;
    }
    if (_originalEnvKeyFile === undefined) {
      delete process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE;
    } else {
      process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE = _originalEnvKeyFile;
    }
    await rm(_tmpDir, { recursive: true, force: true });
  });

  function makeAppConfig(sourceOverrides = {}) {
    return {
      source: {
        github_app_id: '999',
        github_app_installation_id: '12345',
        ...sourceOverrides,
      },
      github_token: () => null,
    };
  }

  it('mints a token from an \\n-escaped inline env var (systemd EnvironmentFile path)', async () => {
    process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY = ESCAPED_PEM;

    globalThis.fetch = async () => mockResponse(201, { token: 'ghs_from_inline_escaped' });

    const config = makeAppConfig();
    const token = await _resolve_token(config);

    assert.equal(token, 'ghs_from_inline_escaped');
  });

  it('mints a token by reading the PEM from a file when no inline env var is set', async () => {
    const keyFilePath = join(_tmpDir, 'app-key.pem');
    await writeFile(keyFilePath, REAL_PEM, 'utf8');

    globalThis.fetch = async () => mockResponse(201, { token: 'ghs_from_file' });

    const config = makeAppConfig({ github_app_private_key_path: keyFilePath });
    const token = await _resolve_token(config);

    assert.equal(token, 'ghs_from_file');
  });

  it('honors CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE when the config field is unset', async () => {
    const keyFilePath = join(_tmpDir, 'app-key-env.pem');
    await writeFile(keyFilePath, REAL_PEM, 'utf8');
    process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE = keyFilePath;

    globalThis.fetch = async () => mockResponse(201, { token: 'ghs_from_file_env' });

    const config = makeAppConfig();
    const token = await _resolve_token(config);

    assert.equal(token, 'ghs_from_file_env');
  });

  it('prefers the inline env var over the file path when both are set', async () => {
    const keyFilePath = join(_tmpDir, 'unused-key.pem');
    await writeFile(keyFilePath, 'not-a-real-pem-should-never-be-read', 'utf8');
    process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY = REAL_PEM;

    globalThis.fetch = async () => mockResponse(201, { token: 'ghs_inline_wins' });

    const config = makeAppConfig({ github_app_private_key_path: keyFilePath });
    const token = await _resolve_token(config);

    assert.equal(token, 'ghs_inline_wins');
  });

  it('throws an actionable AdapterError naming both options when neither is configured', async () => {
    const config = makeAppConfig();

    await assert.rejects(
      () => _resolve_token(config),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'auth_failure');
        assert.ok(
          err.message.includes('CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY'),
          'error should name the inline env var',
        );
        assert.ok(
          err.message.includes('github_app_private_key_path') &&
            err.message.includes('CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE'),
          'error should name the file-path option',
        );
        return true;
      },
    );
  });

  it('throws an actionable AdapterError when the configured file path cannot be read', async () => {
    const missingPath = join(_tmpDir, 'does-not-exist.pem');
    const config = makeAppConfig({ github_app_private_key_path: missingPath });

    await assert.rejects(
      () => _resolve_token(config),
      (err) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'auth_failure');
        assert.ok(err.message.includes(missingPath));
        return true;
      },
    );
  });
});
