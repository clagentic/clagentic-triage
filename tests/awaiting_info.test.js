/**
 * Tests for src/awaiting_info.js (lr-910ca2) — awaiting_info classification,
 * reply detection, and reply-triggered re-assessment.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  isAwaitingInfoVerdict,
  resolveQueueReason,
  needsInfoLabel,
  findQualifyingReply,
  reassessAwaitingInfoItem,
  processAwaitingInfoItems,
} from '../src/awaiting_info.js';
import { QueueError } from '../src/queue.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides = {}) {
  return {
    confidence_threshold: 0.7,
    auto_approve: [],
    pending_queue: '.triage/pending-test.jsonl',
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  return {
    id: 'owner/repo#328',
    type: 'issue',
    title: 'Something broke',
    body: 'It does not work.',
    author: 'bradorchard',
    repo: 'owner/repo',
    number: 328,
    metadata: {},
    ...overrides,
  };
}

function makeAssessment(overrides = {}) {
  return {
    verdict: 'accept',
    confidence: 0.9,
    reasoning: 'Need the console version to reproduce.',
    suggested_action: {
      classes: ['respond', 'dispatch'],
      body: 'Which version of @clagentic/console are you running?',
      dispatch_target: null,
      labels: [],
    },
    model_used: 'test-model',
    assessed_at: '2026-07-10T00:00:00Z',
    event_id: 'owner/repo#328',
    ...overrides,
  };
}

function makeQueueItem(overrides = {}) {
  return {
    id: 'item-1',
    queued_at: '2026-07-10T00:00:00.000Z',
    queue_reason: 'awaiting_info',
    event: makeEvent(),
    assessment: makeAssessment(),
    status: 'pending',
    resolved_at: null,
    resolved_action: null,
    dispatch_results: null,
    ...overrides,
  };
}

function makeComment({ login = 'bradorchard', type = 'User', body = 'v1.2.3', created_at } = {}) {
  return { user: { login, type }, body, created_at };
}

// ---------------------------------------------------------------------------
// isAwaitingInfoVerdict / resolveQueueReason
// ---------------------------------------------------------------------------

describe('isAwaitingInfoVerdict', () => {
  it('is true for a needs_changes verdict with respond-only classes (matches #328\'s real stored shape)', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { classes: ['respond'], body: 'Which version of @clagentic/console are you running?', dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), true);
  });

  it('is true for a needs_changes verdict with respond mixed with another class', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { classes: ['respond', 'dispatch'], body: 'Please clarify X.', dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), true);
  });

  it('is false for an accept verdict with respond-only classes (plain acknowledgement, nothing pending)', () => {
    const assessment = makeAssessment({
      verdict: 'accept',
      suggested_action: { classes: ['respond'], body: 'Thanks!', dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), false);
  });

  it('is false when respond has no body, even for a needs_changes verdict', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { classes: ['respond', 'dispatch'], body: null, dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), false);
  });

  it('is false when respond has a blank/whitespace-only body, even for a needs_changes verdict', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { classes: ['respond', 'dispatch'], body: '   ', dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), false);
  });

  it('is false when the verdict is needs_changes but has no respond class at all (e.g. escalate-only)', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { classes: ['escalate'], body: null, dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), false);
  });

  it('normalizes a legacy singular suggested_action.class for a needs_changes verdict', () => {
    const assessment = makeAssessment({
      verdict: 'needs_changes',
      suggested_action: { class: 'respond', body: 'hi', dispatch_target: null, labels: [] },
    });
    assert.equal(isAwaitingInfoVerdict(assessment), true);
  });
});

describe('resolveQueueReason', () => {
  it('returns awaiting_info when the verdict qualifies', () => {
    const assessment = makeAssessment({ verdict: 'needs_changes' });
    assert.equal(resolveQueueReason(assessment, 'awaiting_approval'), 'awaiting_info');
  });

  it('returns the default reason when the verdict does not qualify', () => {
    const assessment = makeAssessment({
      verdict: 'accept',
      suggested_action: { classes: ['dispatch'], body: null, dispatch_target: null, labels: [] },
    });
    assert.equal(resolveQueueReason(assessment, 'awaiting_approval'), 'awaiting_approval');
  });

  it('never reclassifies low_confidence, even for a qualifying verdict', () => {
    const assessment = makeAssessment({ verdict: 'needs_changes' });
    assert.equal(resolveQueueReason(assessment, 'low_confidence'), 'low_confidence');
  });
});

describe('needsInfoLabel', () => {
  it('uses the default status namespace', () => {
    assert.equal(needsInfoLabel({}), 'status/needs-info');
  });

  it('respects a custom status_namespace', () => {
    const config = { labels: { status_namespace: 'lifecycle' } };
    assert.equal(needsInfoLabel(config), 'lifecycle/needs-info');
  });
});

// ---------------------------------------------------------------------------
// findQualifyingReply
// ---------------------------------------------------------------------------

describe('findQualifyingReply', () => {
  it('returns null when there is no reply at all', async () => {
    const item = makeQueueItem();
    const adapter = { list_comments: async () => [] };
    const reply = await findQualifyingReply(makeConfig(), adapter, item);
    assert.equal(reply, null);
  });

  it('returns null when the last comment is from the triage bot itself', async () => {
    const item = makeQueueItem();
    const adapter = {
      list_comments: async () => [
        makeComment({ login: 'bradorchard', created_at: '2026-07-12T00:00:00Z' }),
        makeComment({ login: 'clagentic-triage[bot]', type: 'Bot', created_at: '2026-07-13T00:00:00Z' }),
      ],
    };
    const reply = await findQualifyingReply(makeConfig(), adapter, item);
    assert.equal(reply, null);
  });

  it('finds a qualifying non-bot reply as the last comment, regardless of its timestamp relative to queued_at', async () => {
    const item = makeQueueItem({ queued_at: '2026-07-10T00:00:00.000Z' });
    const reply = makeComment({ created_at: '2026-07-14T00:00:00Z', body: 'running v1.2.3' });
    const adapter = { list_comments: async () => [reply] };

    const found = await findQualifyingReply(makeConfig(), adapter, item);
    assert.equal(found, reply);
  });

  // Regression test for clagentic/clagentic-console#328 (lr-2ed0f0): the
  // reporter's reply already existed in the thread BEFORE this queue entry
  // was created/re-created (e.g. a re-triage during operator remediation).
  // Marker-timestamp comparison against queued_at would incorrectly treat
  // the reply as "too early" and skip it — last-comment authorship must find
  // it regardless.
  it('finds a qualifying reply that predates queued_at (reply already existed before a late/re-created queue entry)', async () => {
    const item = makeQueueItem({ queued_at: '2026-07-14T18:49:48.000Z' });
    const reply = makeComment({
      login: 'bradorchard',
      created_at: '2026-07-14T11:43:00.000Z',
      body: 'Running console v1.2.3',
    });
    const adapter = { list_comments: async () => [reply] };

    const found = await findQualifyingReply(makeConfig(), adapter, item);
    assert.equal(found, reply);
  });

  it('uses only the LAST comment as the signal — an earlier non-bot reply followed by a later bot comment does not qualify', async () => {
    const item = makeQueueItem({ queued_at: '2026-07-10T00:00:00.000Z' });
    const adapter = {
      list_comments: async () => [
        makeComment({ login: 'bradorchard', created_at: '2026-07-11T00:00:00Z', body: 'v1.2.3' }),
        makeComment({ login: 'clagentic-triage[bot]', type: 'Bot', created_at: '2026-07-12T00:00:00Z' }),
      ],
    };
    const reply = await findQualifyingReply(makeConfig(), adapter, item);
    assert.equal(reply, null);
  });
});

// ---------------------------------------------------------------------------
// reassessAwaitingInfoItem — uses a real temp-file queue (fs-backed)
// ---------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, readAll } from '../src/queue.js';
import { processEvent } from '../src/pipeline.js';
import { startLlmStub } from './fixtures/llm-stub.js';

function tmpQueuePath() {
  return join(tmpdir(), `triage-awaiting-info-test-${randomBytes(6).toString('hex')}`, 'pending.jsonl');
}

// The real processEvent runs against a local model stub, so routing, execution and the
// queue records under test are the shipped ones, not a copy.
const DISPATCH_VERDICT = {
  verdict: 'accept',
  confidence: 0.95,
  reasoning: 'Needs the maintainers.',
  suggested_action: { classes: ['dispatch'], body: null, dispatch_target: 'lore', labels: [] },
};
const CLOSE_VERDICT = {
  ...DISPATCH_VERDICT,
  suggested_action: { classes: ['close'], body: null, dispatch_target: null, labels: [] },
};

async function withReassessEnv(verdict, overrides, run) {
  const stub = await startLlmStub(verdict);
  try {
    const config = makeConfig({
      pending_queue: tmpQueuePath(),
      runner: 'openai-compatible',
      runner_url: stub.url,
      model: 'm',
      github_token: () => null,
      ...overrides,
    });
    const closed = [];
    const reply = makeComment({ created_at: '2026-07-14T00:00:00Z', body: 'v1.2.3' });
    const adapter = {
      list_comments: async () => [reply],
      close_item: async (_c, event) => { closed.push(event.id); },
      label_item: async () => {},
      unlabel_item: async () => {},
      get_item_labels: async () => [],
    };
    await run({ config, stub, adapter, reply, closed, deps: { processEvent } });
  } finally {
    await stub.close();
  }
}

describe('reassessAwaitingInfoItem', () => {
  it('resolves the stale entry as superseded and enqueues a fresh verdict via normal router rules', async () => {
    await withReassessEnv(DISPATCH_VERDICT, { auto_approve: [] }, async ({ config, adapter, reply, deps }) => {
      const enqueued = await enqueue(config, {
        event: makeEvent(),
        assessment: makeAssessment(),
        queue_reason: 'awaiting_info',
      });

      const { result } = await reassessAwaitingInfoItem(config, adapter, enqueued, reply, deps);

      // 'dispatch' is not in auto_approve, so route()'s default HITL rule
      // queues it as 'awaiting_approval' — normal router.js rules, no special
      // extra-caution gate (explicit design decision for this task).
      assert.equal(result.status, 'queued');
      assert.equal(result.queue_reason, 'awaiting_approval');

      const all = await readAll(config);
      const old = all.find((i) => i.id === enqueued.id);
      assert.equal(old.status, 'superseded');
      assert.notEqual(old.resolved_at, null);

      const fresh = all.find((i) => i.id !== enqueued.id);
      assert.ok(fresh, 'fresh item should be present in the queue file');
      assert.equal(fresh.status, 'pending');
      assert.equal(fresh.queue_reason, 'awaiting_approval');
      assert.equal(fresh.reassessed_from, enqueued.id);
      assert.equal(fresh.assessment.suggested_action.classes[0], 'dispatch');
    });
  });

  it('folds the reply into the event body passed to enrich/assess', async () => {
    await withReassessEnv(CLOSE_VERDICT, {}, async ({ config, stub, adapter, reply, deps }) => {
      const enqueued = await enqueue(config, {
        event: makeEvent({ body: 'Original report.' }),
        assessment: makeAssessment(),
        queue_reason: 'awaiting_info',
      });

      await reassessAwaitingInfoItem(config, adapter, enqueued, reply, deps);

      assert.match(stub.prompts[0], /Original report\./);
      assert.match(stub.prompts[0], /bradorchard/);
      assert.match(stub.prompts[0], /v1\.2\.3/);
    });
  });

  it('dispatches immediately and executes the action when the fresh verdict clears auto_approve', async () => {
    await withReassessEnv(CLOSE_VERDICT, { auto_approve: ['close'] }, async ({ config, adapter, reply, closed, deps }) => {
      const enqueued = await enqueue(config, {
        event: makeEvent(),
        assessment: makeAssessment(),
        queue_reason: 'awaiting_info',
      });

      const { result } = await reassessAwaitingInfoItem(config, adapter, enqueued, reply, deps);

      assert.equal(result.status, 'dispatched');
      assert.deepEqual(closed, [makeEvent().id], 'the verdict action must have executed once');

      // The superseded entry plus the resolved record that marks the reply as consumed.
      const all = await readAll(config);
      assert.equal(all.length, 2);
      assert.equal(all[0].status, 'superseded');
      assert.equal(all[1].status, 'dispatched');
      assert.equal(all[1].reassessed_from, enqueued.id);
    });
  });

  it('backs off without executing or recording when the item was already resolved (double-processing guard)', async () => {
    await withReassessEnv(CLOSE_VERDICT, { auto_approve: ['close'] }, async ({ config, stub, adapter, reply, closed, deps }) => {
      const enqueued = await enqueue(config, {
        event: makeEvent(),
        assessment: makeAssessment(),
        queue_reason: 'awaiting_info',
      });

      // Simulate a concurrent resolution (e.g. stale.js's idle-close sweep, or
      // a human override) that already resolved the item before this
      // re-assessment call's resolveItem runs.
      const { resolveItem } = await import('../src/queue.js');
      await resolveItem(config, enqueued.id, { action: 'overridden', resolved_action_class: 'close' });

      const { result } = await reassessAwaitingInfoItem(config, adapter, enqueued, reply, deps);

      assert.equal(result, null);
      assert.deepEqual(closed, []);
      assert.equal(stub.prompts.length, 0, 'nothing is assessed once another path resolved the item');

      const all = await readAll(config);
      // Still exactly one entry — the already-overridden one. No duplicate.
      assert.equal(all.length, 1);
      assert.equal(all[0].status, 'overridden');
    });
  });

  it('propagates non-already_resolved QueueErrors', async () => {
    await withReassessEnv(CLOSE_VERDICT, {}, async ({ config, adapter, reply, deps }) => {
      const enqueued = await enqueue(config, {
        event: makeEvent(),
        assessment: makeAssessment(),
        queue_reason: 'awaiting_info',
      });
      // Corrupt the id so resolveItem throws 'not_found' instead of 'already_resolved'.
      const badItem = { ...enqueued, id: 'does-not-exist' };

      await assert.rejects(
        () => reassessAwaitingInfoItem(config, adapter, badItem, reply, deps),
        (err) => err instanceof QueueError && err.code === 'not_found',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// processAwaitingInfoItems — batch driver
// ---------------------------------------------------------------------------

describe('processAwaitingInfoItems', () => {
  it('re-assesses only items with a qualifying reply; leaves the rest untouched', async () => {
    // Both items share one queue file, matching how a single poll cycle
    // reads/writes exactly one queue for the whole batch.
    const config = makeConfig({ pending_queue: tmpQueuePath() });
    const itemWithReply = await enqueue(config, {
      event: makeEvent({ id: 'owner/repo#328', number: 328 }),
      assessment: makeAssessment(),
      queue_reason: 'awaiting_info',
    });
    const itemNoReply = await enqueue(config, {
      event: makeEvent({ id: 'owner/repo#329', number: 329 }),
      assessment: makeAssessment(),
      queue_reason: 'awaiting_info',
    });

    const adapter = {
      list_comments: async (_c, event) => {
        // Reply detection is last-comment-authorship based (lr-2ed0f0), not
        // timestamp comparison — an arbitrary past timestamp still qualifies.
        if (event.number === 328) {
          return [makeComment({ created_at: '2026-07-01T00:00:00Z', body: 'v1.2.3' })];
        }
        return []; // no reply for #329
      },
    };

    const stub = await startLlmStub(DISPATCH_VERDICT);
    try {
      const stubbed = { ...config, runner: 'openai-compatible', runner_url: stub.url, model: 'm', github_token: () => null };
      const { reassessed, errors } = await processAwaitingInfoItems(
        stubbed,
        adapter,
        [itemWithReply, itemNoReply],
        { processEvent },
      );

      assert.equal(errors.length, 0);
      assert.equal(reassessed.length, 1);
      assert.equal(reassessed[0].resolved_id, itemWithReply.id);
    } finally {
      await stub.close();
    }
  });

  it('captures a per-item error without halting the batch', async () => {
    const config = makeConfig({ pending_queue: tmpQueuePath() });
    const item = await enqueue(config, {
      event: makeEvent(),
      assessment: makeAssessment(),
      queue_reason: 'awaiting_info',
    });

    const adapter = {
      list_comments: async () => { throw new Error('GitHub API exploded'); },
    };
    const deps = { processEvent: async () => { throw new Error('should not be called'); } };

    const { reassessed, errors } = await processAwaitingInfoItems(config, adapter, [item], deps);

    assert.equal(reassessed.length, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].item_id, item.id);
    assert.match(errors[0].error, /GitHub API exploded/);
  });

  it('is a no-op for an empty items list', async () => {
    const config = makeConfig();
    const adapter = { list_comments: async () => { throw new Error('should not be called'); } };
    const deps = { processEvent: async () => { throw new Error('should not be called'); } };

    const { reassessed, errors } = await processAwaitingInfoItems(config, adapter, [], deps);

    assert.deepEqual(reassessed, []);
    assert.deepEqual(errors, []);
  });
});
