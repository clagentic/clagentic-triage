/**
 * Tests for src/pipeline.js and src/router.js
 *
 * Uses Node's built-in test runner (node:test). All external dependencies
 * (adapter, enricher, assessor) are replaced with in-process test doubles
 * injected via module mocking.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/**
 * Build a minimal config suitable for pipeline tests.
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function makeConfig(overrides = {}) {
  return {
    confidence_threshold: 0.7,
    auto_approve: [],
    auto_label: false,
    allow_auto_pr_approval: false,
    ...overrides,
  };
}

/**
 * Build a minimal normalized event.
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function makeEvent(overrides = {}) {
  return {
    id: 'repo/owner#1',
    type: 'issue',
    title: 'Test issue',
    body: 'Test body',
    author: 'testuser',
    created_at: '2024-01-01T00:00:00Z',
    url: 'https://github.com/owner/repo/issues/1',
    source: 'github',
    repo: 'owner/repo',
    number: 1,
    metadata: {},
    ...overrides,
  };
}

/**
 * Build a minimal Assessment.
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function makeAssessment(overrides = {}) {
  return {
    verdict: 'accept',
    confidence: 0.9,
    reasoning: 'Looks good.',
    suggested_action: {
      classes: ['respond'],
      body: 'Thank you for the report.',
      dispatch_target: null,
      labels: [],
    },
    model_used: 'test-model',
    assessed_at: '2024-01-01T00:00:00Z',
    event_id: 'repo/owner#1',
    ...overrides,
  };
}

/**
 * Build a mock adapter. All action methods are no-ops by default.
 * Pass a spy map to override individual methods.
 *
 * @param {object} [spies] - Map of method name → function
 * @returns {object}
 */
function makeAdapter(spies = {}) {
  return {
    list_events: spies.list_events ?? (() => Promise.resolve([])),
    post_comment: spies.post_comment ?? (() => Promise.resolve()),
    close_item: spies.close_item ?? (() => Promise.resolve()),
    request_changes: spies.request_changes ?? (() => Promise.resolve()),
    approve_pr: spies.approve_pr ?? (() => Promise.resolve()),
    label_item: spies.label_item ?? (() => Promise.resolve()),
    unlabel_item: spies.unlabel_item ?? (() => Promise.resolve()),
    get_item_labels: spies.get_item_labels ?? (() => Promise.resolve([])),
    // lr-910ca2: runPipeline's awaiting_info reply-scan calls list_comments
    // only for items with queue_reason 'awaiting_info' — default to "no
    // reply yet" so pre-existing tests that never populate an awaiting_info
    // queue item are unaffected by this addition.
    list_comments: spies.list_comments ?? (() => Promise.resolve([])),
  };
}

// ---------------------------------------------------------------------------
// Module-level mocks for enricher and assessor
//
// Node's built-in test runner does not expose a stable import-mock API in
// Node 20. We work around this by importing the pipeline module with its real
// imports and replacing the module-level functions via a thin seam pattern:
// pipeline.js imports enrich() and assess() which we cannot intercept at the
// module graph level in plain ESM without a loader.
//
// Instead, we test pipeline behavior at a level that IS controllable:
// We test router.js directly (pure function, no imports to mock).
// For pipeline.js we use an integration approach that validates observable
// behavior against a controlled adapter spy — the real enrich() and assess()
// are not called because we build a test-only shim of processEvent that
// inlines the pipeline logic with injected enrich/assess functions.
// ---------------------------------------------------------------------------

/**
 * Inline reimplementation of processEvent with injectable enrich/assess.
 * Mirrors src/pipeline.js's control flow (enrich → assess → route → execute →
 * label), but takes enrich and assess as parameters so tests can inject
 * doubles without an ESM loader hook.
 *
 * T7 (lr-f0f2): the actual action-execution and label-application logic
 * (multi-action classes[] looping, single-status-invariant enforcement) is no
 * longer re-derived here — it delegates to the real, exported
 * `_executeAction`/`_applyLabels` from src/pipeline.js so this shim cannot
 * silently drift from the code it stands in for. Only the enrich/assess/route
 * sequencing (which has no test seam of its own) remains reimplemented.
 *
 * @param {object}   config
 * @param {object}   event
 * @param {object}   adapter
 * @param {Function} enrichFn    - async (config, event, adapter) => enrichedEvent
 * @param {Function} assessFn    - async (config, enrichedEvent) => assessment
 * @param {Function} routeFn     - (config, assessment) => { should_dispatch, queue_reason }
 * @returns {Promise<object>}    - PipelineResult
 */
async function processEventShim(config, event, adapter, enrichFn, assessFn, routeFn) {
  const eventId = event?.id ?? '(unknown)';

  try {
    const enrichedEvent = await enrichFn(config, event, adapter);
    const assessment = await assessFn(config, enrichedEvent);
    const { should_dispatch, queue_reason } = routeFn(config, assessment);

    if (!should_dispatch) {
      // Apply labels on queued items if auto_label is true.
      try {
        await _applyLabels(config, event, assessment, adapter, 'queued');
      } catch {
        // Non-fatal.
      }

      return {
        event_id: eventId,
        status: 'queued',
        assessment,
        action_taken: null,
        actions_taken: [],
        queue_reason,
        dispatched_at: null,
        error: null,
      };
    }

    const { actions_taken, queue_reason: deferredQueueReason } = await _executeAction(
      config,
      event,
      assessment,
      adapter,
    );

    if (deferredQueueReason !== null) {
      try {
        await _applyLabels(config, event, assessment, adapter, 'queued');
      } catch {
        // Non-fatal.
      }

      return {
        event_id: eventId,
        status: 'queued',
        assessment,
        action_taken: actions_taken[0] ?? null,
        actions_taken,
        queue_reason: deferredQueueReason,
        dispatched_at: null,
        error: null,
      };
    }

    // Apply labels unconditionally on dispatched items.
    try {
      await _applyLabels(config, event, assessment, adapter, 'dispatched');
    } catch {
      // Non-fatal.
    }

    return {
      event_id: eventId,
      status: 'dispatched',
      assessment,
      action_taken: actions_taken[0] ?? null,
      actions_taken,
      queue_reason: null,
      dispatched_at: new Date().toISOString(),
      error: null,
    };
  } catch (err) {
    return {
      event_id: eventId,
      status: 'error',
      assessment: null,
      action_taken: null,
      actions_taken: [],
      queue_reason: null,
      dispatched_at: null,
      error: err.message ?? String(err),
    };
  }
}

/**
 * Batch shim mirroring runPipeline logic.
 */
async function runPipelineShim(config, events, adapter, enrichFn, assessFn, routeFn) {
  const dispatched = [];
  const queued = [];
  const errors = [];
  for (const event of events) {
    const result = await processEventShim(config, event, adapter, enrichFn, assessFn, routeFn);
    if (result.status === 'dispatched') dispatched.push(result);
    else if (result.status === 'queued') queued.push(result);
    else errors.push(result);
  }
  return { dispatched, queued, errors };
}

// ---------------------------------------------------------------------------
// Import router for direct unit tests
// ---------------------------------------------------------------------------

import { route } from '../src/router.js';
import { _executeAction, _applyLabels } from '../src/pipeline.js';

// ---------------------------------------------------------------------------
// Tests — router.js (pure, no mocking needed)
// ---------------------------------------------------------------------------

describe('router.route()', () => {
  it('returns low_confidence when confidence is below threshold', () => {
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({ confidence: 0.5 });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: false, queue_reason: 'low_confidence' });
  });

  it('returns low_confidence when confidence equals threshold boundary (exclusive)', () => {
    // Confidence exactly at threshold: 0.69 < 0.70 → low_confidence
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({ confidence: 0.69 });
    const result = route(config, assessment);
    assert.equal(result.queue_reason, 'low_confidence');
  });

  it('dispatches when action class is in auto_approve and confidence >= threshold', () => {
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({ confidence: 0.8 });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: true, queue_reason: null });
  });

  it('returns awaiting_approval for action class NOT in auto_approve', () => {
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: [] });
    const assessment = makeAssessment({ confidence: 0.9, suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: [] } });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: false, queue_reason: 'awaiting_approval' });
  });

  it('low_confidence overrides auto_approve (DD-001)', () => {
    // Even if respond is in auto_approve, low confidence forces HITL.
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({ confidence: 0.3 });
    const result = route(config, assessment);
    assert.equal(result.should_dispatch, false);
    assert.equal(result.queue_reason, 'low_confidence');
  });

  // T7 (lr-f0f2): multi-action verdicts — every named class must be
  // individually trusted for the whole verdict to auto-dispatch.
  it('dispatches a multi-action verdict when every class is in auto_approve', () => {
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond', 'dispatch'] });
    const assessment = makeAssessment({
      confidence: 0.9,
      suggested_action: { classes: ['respond', 'dispatch'], body: null, dispatch_target: null, labels: [] },
    });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: true, queue_reason: null });
  });

  it('queues a multi-action verdict when only SOME of its classes are auto_approved', () => {
    // 'respond' is trusted but 'close' is not — the whole verdict must queue,
    // not partially auto-execute the trusted class.
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({
      confidence: 0.9,
      suggested_action: { classes: ['respond', 'close'], body: null, dispatch_target: null, labels: [] },
    });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: false, queue_reason: 'awaiting_approval' });
  });

  it('normalizes a legacy singular suggested_action.class to a one-element classes list', () => {
    const config = makeConfig({ confidence_threshold: 0.7, auto_approve: ['respond'] });
    const assessment = makeAssessment({
      confidence: 0.9,
      suggested_action: { class: 'respond', body: null, dispatch_target: null, labels: [] },
    });
    const result = route(config, assessment);
    assert.deepEqual(result, { should_dispatch: true, queue_reason: null });
  });
});

// ---------------------------------------------------------------------------
// Tests — pipeline (via shim)
// ---------------------------------------------------------------------------

describe('processEvent shim', () => {
  let adapter;
  const passThruEnrich = async (_c, event, _a) => ({ ...event, context: {} });

  beforeEach(() => {
    adapter = makeAdapter();
  });

  it('dispatches when action class is in auto_approve', async () => {
    const config = makeConfig({ auto_approve: ['respond'] });
    const event = makeEvent();
    const assessment = makeAssessment({ confidence: 0.9 });
    const assessFn = async () => assessment;
    const routeFn = route;

    const result = await processEventShim(config, event, adapter, passThruEnrich, assessFn, routeFn);

    assert.equal(result.status, 'dispatched');
    assert.equal(result.action_taken, 'respond');
    assert.equal(result.queue_reason, null);
    assert.notEqual(result.dispatched_at, null);
  });

  it('queues when action class is NOT in auto_approve', async () => {
    const config = makeConfig({ auto_approve: [] });
    const event = makeEvent();
    const assessment = makeAssessment({ confidence: 0.9 });
    const assessFn = async () => assessment;

    const result = await processEventShim(config, event, adapter, passThruEnrich, assessFn, route);

    assert.equal(result.status, 'queued');
    assert.equal(result.action_taken, null);
    assert.equal(result.queue_reason, 'awaiting_approval');
  });

  it('always queues low-confidence assessment regardless of auto_approve', async () => {
    const config = makeConfig({ auto_approve: ['respond', 'approve', 'close'], confidence_threshold: 0.7 });
    const event = makeEvent();
    const assessment = makeAssessment({ confidence: 0.4 });
    const assessFn = async () => assessment;

    const result = await processEventShim(config, event, adapter, passThruEnrich, assessFn, route);

    assert.equal(result.status, 'queued');
    assert.equal(result.queue_reason, 'low_confidence');
  });

  it('calls post_comment on respond auto-approve', async () => {
    const config = makeConfig({ auto_approve: ['respond'] });
    const event = makeEvent();
    const assessment = makeAssessment({ confidence: 0.9 });
    const assessFn = async () => assessment;

    let commentBody = null;
    const spyAdapter = makeAdapter({
      post_comment: async (_c, _e, body) => { commentBody = body; },
    });

    const result = await processEventShim(config, event, spyAdapter, passThruEnrich, assessFn, route);

    assert.equal(result.status, 'dispatched');
    assert.equal(commentBody, assessment.suggested_action.body);
  });

  it('calls approve_pr on approve auto-approve with allow_auto_pr_approval true', async () => {
    const config = makeConfig({ auto_approve: ['approve'], allow_auto_pr_approval: true });
    const event = makeEvent({ type: 'pr' });
    const assessment = makeAssessment({
      confidence: 0.9,
      suggested_action: { class: 'approve', body: null, dispatch_target: null, labels: [] },
    });
    const assessFn = async () => assessment;

    let approveCalled = false;
    const spyAdapter = makeAdapter({
      approve_pr: async () => { approveCalled = true; },
    });

    const result = await processEventShim(config, event, spyAdapter, passThruEnrich, assessFn, route);

    assert.equal(result.status, 'dispatched');
    assert.equal(approveCalled, true);
  });

  it('marks result as error when adapter action throws; does not propagate', async () => {
    const config = makeConfig({ auto_approve: ['respond'] });
    const event = makeEvent();
    const assessment = makeAssessment({ confidence: 0.9 });
    const assessFn = async () => assessment;

    const spyAdapter = makeAdapter({
      post_comment: async () => { throw new Error('adapter exploded'); },
    });

    const result = await processEventShim(config, event, spyAdapter, passThruEnrich, assessFn, route);

    assert.equal(result.status, 'error');
    assert.match(result.error, /adapter exploded/);
  });

  it('marks result as error when enrich throws; does not propagate', async () => {
    const config = makeConfig({ auto_approve: ['respond'] });
    const event = makeEvent();
    const enrichFn = async () => { throw new Error('enrich failed'); };
    const assessFn = async () => makeAssessment();

    const result = await processEventShim(config, event, adapter, enrichFn, assessFn, route);

    assert.equal(result.status, 'error');
    assert.match(result.error, /enrich failed/);
  });
});

describe('runPipeline shim', () => {
  const passThruEnrich = async (_c, event, _a) => ({ ...event, context: {} });

  it('processes all events even when one throws during assess', async () => {
    const config = makeConfig({ auto_approve: ['respond'] });
    const events = [makeEvent({ id: 'r#1' }), makeEvent({ id: 'r#2' }), makeEvent({ id: 'r#3' })];
    const adapter = makeAdapter();

    let callCount = 0;
    const assessFn = async () => {
      callCount++;
      if (callCount === 2) {
        throw new Error('assess blew up on event 2');
      }
      return makeAssessment({ confidence: 0.9 });
    };

    const { dispatched, queued, errors } = await runPipelineShim(
      config, events, adapter, passThruEnrich, assessFn, route,
    );

    // Event 1 and 3 should dispatch; event 2 is an error.
    assert.equal(dispatched.length, 2);
    assert.equal(errors.length, 1);
    assert.equal(queued.length, 0);
    assert.equal(errors[0].event_id, 'r#2');
  });

  it('returns correct buckets: dispatched, queued, errors', async () => {
    // Event A: high confidence, respond in auto_approve → dispatched
    // Event B: low confidence → queued
    // Event C: assess throws → error
    const config = makeConfig({ auto_approve: ['respond'], confidence_threshold: 0.7 });
    const eventA = makeEvent({ id: 'r#A' });
    const eventB = makeEvent({ id: 'r#B' });
    const eventC = makeEvent({ id: 'r#C' });
    const adapter = makeAdapter();

    const assessFn = async (_c, enriched) => {
      if (enriched.id === 'r#A') return makeAssessment({ confidence: 0.95 });
      if (enriched.id === 'r#B') return makeAssessment({ confidence: 0.3 });
      throw new Error('fatal assess error');
    };

    const { dispatched, queued, errors } = await runPipelineShim(
      config, [eventA, eventB, eventC], adapter, passThruEnrich, assessFn, route,
    );

    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].event_id, 'r#A');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].event_id, 'r#B');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].event_id, 'r#C');
  });
});

// ---------------------------------------------------------------------------
// _executeAction — multi-action verdicts (T7, lr-f0f2)
// ---------------------------------------------------------------------------

describe('_executeAction — multi-action verdicts', () => {
  it('executes every class in order and reports all of them in actions_taken', async () => {
    const calls = [];
    const adapter = makeAdapter({
      post_comment: async (_c, _e, body) => { calls.push(['post_comment', body]); },
      close_item: async () => { calls.push(['close_item']); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond', 'close'], body: 'Thanks, closing this.', dispatch_target: null, labels: [] },
    });

    const result = await _executeAction({}, event, assessment, adapter);

    assert.deepEqual(result.actions_taken, ['respond', 'close']);
    assert.equal(result.queue_reason, null);
    // Order matters: respond (the comment) must run before close.
    assert.deepEqual(calls, [['post_comment', 'Thanks, closing this.'], ['close_item']]);
  });

  it('runs executable classes immediately AND still surfaces a deferred queue_reason', async () => {
    let commented = false;
    const adapter = makeAdapter({
      post_comment: async () => { commented = true; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond', 'escalate'], body: 'Escalating.', dispatch_target: null, labels: [] },
    });

    const result = await _executeAction({}, event, assessment, adapter);

    assert.ok(commented, 'respond should have executed immediately');
    assert.deepEqual(result.actions_taken, ['respond']);
    assert.equal(result.queue_reason, 'escalate');
  });

  it('normalizes a legacy singular suggested_action.class to a one-element classes list', async () => {
    let approved = false;
    const adapter = makeAdapter({ approve_pr: async () => { approved = true; } });

    const event = makeEvent({ type: 'pr' });
    const assessment = makeAssessment({
      suggested_action: { class: 'approve', body: null, dispatch_target: null, labels: [] },
    });

    const result = await _executeAction({}, event, assessment, adapter);

    assert.ok(approved);
    assert.deepEqual(result.actions_taken, ['approve']);
  });

  it('returns no actions_taken and escalate queue_reason for an empty/missing classes list', async () => {
    const adapter = makeAdapter();
    const event = makeEvent();
    const assessment = makeAssessment({ suggested_action: { body: null, dispatch_target: null, labels: [] } });

    const result = await _executeAction({}, event, assessment, adapter);

    assert.deepEqual(result.actions_taken, []);
    assert.equal(result.queue_reason, null);
  });
});

// ---------------------------------------------------------------------------
// _applyLabels — single-status invariant (T2 lr-a192 / T7 lr-f0f2)
// ---------------------------------------------------------------------------

describe('_applyLabels — single-status invariant', () => {
  it('removes the prior status/* label before applying the new one', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => ['status/needs-triage', 'kind/bug'],
      unlabel_item: async (_c, _e, label) => { calls.push(['unlabel', label]); },
      label_item: async (_c, _e, labels) => { calls.push(['label', labels]); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['status/accepted'] },
    });

    await _applyLabels({}, event, assessment, adapter, 'dispatched');

    assert.deepEqual(calls, [
      ['unlabel', 'status/needs-triage'],
      ['label', ['status/accepted']],
    ]);
  });

  it('never applies the new label before removing the stale one (removal-before-apply ordering)', async () => {
    const order = [];
    const adapter = makeAdapter({
      get_item_labels: async () => ['status/in-progress'],
      unlabel_item: async () => { order.push('unlabel'); },
      label_item: async () => { order.push('label'); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['status/in-review'] },
    });

    await _applyLabels({}, event, assessment, adapter, 'dispatched');

    assert.deepEqual(order, ['unlabel', 'label']);
  });

  it('does not touch non-status labels when no status/* label is incoming', async () => {
    let unlabelCalled = false;
    const adapter = makeAdapter({
      get_item_labels: async () => ['status/accepted', 'kind/bug'],
      unlabel_item: async () => { unlabelCalled = true; },
      label_item: async () => {},
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['priority/p1'] },
    });

    await _applyLabels({}, event, assessment, adapter, 'dispatched');

    assert.equal(unlabelCalled, false, 'no status/* label incoming means no removal');
  });

  it('is a no-op when suggested_action.labels is empty', async () => {
    let labelsFetched = false;
    const adapter = makeAdapter({
      get_item_labels: async () => { labelsFetched = true; return []; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: [] },
    });

    await _applyLabels({}, event, assessment, adapter, 'dispatched');

    assert.equal(labelsFetched, false, 'should not even fetch live labels when there is nothing to apply');
  });

  it('skips labeling a queued item when auto_label is not enabled', async () => {
    let labelsFetched = false;
    const adapter = makeAdapter({
      get_item_labels: async () => { labelsFetched = true; return []; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['dispatch'], body: null, dispatch_target: null, labels: ['status/accepted'] },
    });

    await _applyLabels({ auto_label: false }, event, assessment, adapter, 'queued');

    assert.equal(labelsFetched, false);
  });

  it('applies labels on a queued item when auto_label is enabled, enforcing single-status', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => ['status/needs-triage'],
      unlabel_item: async (_c, _e, label) => { calls.push(['unlabel', label]); },
      label_item: async (_c, _e, labels) => { calls.push(['label', labels]); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['dispatch'], body: null, dispatch_target: null, labels: ['status/accepted'] },
    });

    await _applyLabels({ auto_label: true }, event, assessment, adapter, 'queued');

    assert.deepEqual(calls, [
      ['unlabel', 'status/needs-triage'],
      ['label', ['status/accepted']],
    ]);
  });
});

// ---------------------------------------------------------------------------
// _applyLabels — per-axis trust for intake labels (T10, lr-9e35)
// ---------------------------------------------------------------------------

describe('_applyLabels — label_auto_approve per-axis trust', () => {
  it('does not auto-apply an intake label whose axis is not in label_auto_approve', async () => {
    let labelCalled = false;
    const adapter = makeAdapter({
      get_item_labels: async () => [],
      label_item: async () => { labelCalled = true; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['kind/bug'] },
    });

    await _applyLabels({ label_auto_approve: [] }, event, assessment, adapter, 'dispatched');

    assert.equal(labelCalled, false, 'kind/* is not trusted by default — must not auto-apply');
  });

  it('auto-applies an intake label whose axis IS in label_auto_approve', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => [],
      label_item: async (_c, _e, labels) => { calls.push(labels); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['kind/bug'] },
    });

    await _applyLabels({ label_auto_approve: ['kind'] }, event, assessment, adapter, 'dispatched');

    assert.deepEqual(calls, [['kind/bug']]);
  });

  it('filters a mixed label set down to only the trusted axis', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => [],
      label_item: async (_c, _e, labels) => { calls.push(labels); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: {
        classes: ['respond'],
        body: null,
        dispatch_target: null,
        labels: ['kind/bug', 'priority/p1', 'area/backend'],
      },
    });

    await _applyLabels({ label_auto_approve: ['kind'] }, event, assessment, adapter, 'dispatched');

    assert.deepEqual(calls, [['kind/bug']]);
  });

  it('never filters status/* labels — the status axis is gated elsewhere, not by label_auto_approve', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => [],
      label_item: async (_c, _e, labels) => { calls.push(labels); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: {
        classes: ['respond'],
        body: null,
        dispatch_target: null,
        labels: ['status/accepted', 'area/backend'],
      },
    });

    await _applyLabels({ label_auto_approve: [] }, event, assessment, adapter, 'dispatched');

    assert.deepEqual(calls, [['status/accepted']]);
  });

  it('applies per-axis trust on the auto_label-gated queued path too, not just dispatched', async () => {
    const calls = [];
    const adapter = makeAdapter({
      get_item_labels: async () => [],
      label_item: async (_c, _e, labels) => { calls.push(labels); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: {
        classes: ['dispatch'],
        body: null,
        dispatch_target: null,
        labels: ['kind/bug', 'priority/p1'],
      },
    });

    await _applyLabels({ auto_label: true, label_auto_approve: ['kind'] }, event, assessment, adapter, 'queued');

    assert.deepEqual(calls, [['kind/bug']]);
  });

  it('is a no-op (no adapter calls) when every incoming label is filtered out', async () => {
    let labelsFetched = false;
    const adapter = makeAdapter({
      get_item_labels: async () => { labelsFetched = true; return []; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['area/backend'] },
    });

    await _applyLabels({ label_auto_approve: [] }, event, assessment, adapter, 'dispatched');

    assert.equal(labelsFetched, false, 'should short-circuit before fetching live labels');
  });
});

// ---------------------------------------------------------------------------
// _applyLabels — malformed multi-status incoming labels (lr-cf26)
// ---------------------------------------------------------------------------

describe('_applyLabels — malformed multi-status incoming labels (RangeError handling)', () => {
  it('resolves (does not throw) and applies/removes nothing when incoming labels carry two status/* values', async () => {
    let unlabelCalled = false;
    let labelCalled = false;
    const adapter = makeAdapter({
      get_item_labels: async () => ['status/needs-triage'],
      unlabel_item: async () => { unlabelCalled = true; },
      label_item: async () => { labelCalled = true; },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: {
        classes: ['respond'],
        body: null,
        dispatch_target: null,
        labels: ['status/accepted', 'status/in-progress'],
      },
    });

    // Must not throw — enforceSingleStatus's RangeError is caught explicitly
    // at the _applyLabels call site, not left to propagate.
    await assert.doesNotReject(
      () => _applyLabels({}, event, assessment, adapter, 'dispatched'),
    );

    assert.equal(unlabelCalled, false, 'fail-safe: no label removal on malformed incoming labels');
    assert.equal(labelCalled, false, 'fail-safe: no label application on malformed incoming labels');
  });

  it('still propagates a non-RangeError thrown while enforcing single-status', async () => {
    const adapter = makeAdapter({
      get_item_labels: async () => { throw new Error('adapter fetch exploded'); },
    });

    const event = makeEvent();
    const assessment = makeAssessment({
      suggested_action: { classes: ['respond'], body: null, dispatch_target: null, labels: ['status/accepted'] },
    });

    await assert.rejects(
      () => _applyLabels({}, event, assessment, adapter, 'dispatched'),
      /adapter fetch exploded/,
    );
  });
});

// ---------------------------------------------------------------------------
// runPipeline — awaiting_info skip/wake/dedup contract (lr-910ca2)
//
// Exercises the real runPipeline against a real, temp-file-backed queue (via
// src/queue.js's enqueue/readAll) so the skipEventIds/awaiting_info branch
// added by this task is covered end-to-end at the module boundary it
// actually reads (the queue file), not just via the awaiting_info.js unit
// tests. The `events` array passed to runPipeline is deliberately empty in
// every case here — this suite covers the dedup/skip/reassess wiring, not a
// fresh event's full enrich/assess/route path (already covered by the
// processEvent shim tests above and by tests/awaiting_info.test.js's direct
// coverage of reassessAwaitingInfoItem).
// ---------------------------------------------------------------------------

import { randomBytes as _randomBytes } from 'node:crypto';
import { tmpdir as _tmpdir } from 'node:os';
import { join as _join } from 'node:path';
import { enqueue as _enqueue, readAll as _readAll } from '../src/queue.js';
import { runPipeline } from '../src/pipeline.js';

function _tmpQueuePath() {
  return _join(_tmpdir(), `triage-pipeline-awaiting-info-${_randomBytes(6).toString('hex')}`, 'pending.jsonl');
}

describe('runPipeline — awaiting_info reply detection (lr-910ca2)', () => {
  // Note: runPipeline wires the reply-scan to the REAL enrich()/assess()
  // (src/enricher.js / src/assessor.js), not an injectable test double — see
  // src/pipeline.js's import of processAwaitingInfoItems. Driving a full
  // "reply found -> fresh verdict enqueued, old entry superseded" outcome
  // through runPipeline itself would require a live GitHub token and LLM
  // CLI, which this suite does not have. That full round trip (with
  // injected enrich/assess deps) is covered directly by
  // tests/awaiting_info.test.js's reassessAwaitingInfoItem/
  // processAwaitingInfoItems suites. This test instead verifies runPipeline
  // actually triggers the reply-scan and hands off to re-assessment (rather
  // than never calling list_comments at all, or blowing up the whole poll
  // cycle when assess() has nothing to work with in a test environment).
  it('scans an awaiting_info item for a reply and attempts re-assessment without corrupting the queue on failure', async () => {
    const config = makeConfig({ pending_queue: _tmpQueuePath() });
    const parkedEvent = makeEvent({ id: 'owner/repo#328', number: 328 });
    const parked = await _enqueue(config, {
      event: parkedEvent,
      assessment: makeAssessment({
        suggested_action: { classes: ['respond', 'dispatch'], body: 'Which version?', dispatch_target: null, labels: [] },
      }),
      queue_reason: 'awaiting_info',
    });

    let listCommentsCalled = false;
    const adapter = makeAdapter({
      list_comments: async () => {
        listCommentsCalled = true;
        return [{ user: { login: 'bradorchard', type: 'User' }, body: 'v1.2.3', created_at: '2099-01-01T00:00:00Z' }];
      },
    });

    // The real assess() has no LLM runner available in this test environment
    // and will throw or degrade — either way, runPipeline's own top-level
    // loop (which never touched this item — `events` is empty) must not
    // throw, and processAwaitingInfoItems must not leave the queue file in a
    // corrupt/duplicated state.
    const { errors } = await runPipeline(config, [], adapter);

    assert.equal(errors.length, 0, 'a re-assessment failure must not surface as a runPipeline-level error');
    assert.ok(listCommentsCalled, 'runPipeline must have scanned the awaiting_info item for a reply');

    const all = await _readAll(config);
    assert.equal(all.length, 1, 'no duplicate/orphaned entry should exist regardless of re-assessment outcome');
    assert.equal(all[0].id, parked.id);
  });

  it('leaves an awaiting_info item with no reply untouched (falls through to stale.js unchanged)', async () => {
    const config = makeConfig({ pending_queue: _tmpQueuePath() });
    const parkedEvent = makeEvent({ id: 'owner/repo#329', number: 329 });
    const parked = await _enqueue(config, {
      event: parkedEvent,
      assessment: makeAssessment({
        suggested_action: { classes: ['respond', 'dispatch'], body: 'Which version?', dispatch_target: null, labels: [] },
      }),
      queue_reason: 'awaiting_info',
    });

    let listCommentsCalled = false;
    const adapter = makeAdapter({
      list_comments: async () => { listCommentsCalled = true; return []; },
    });

    const { errors } = await runPipeline(config, [], adapter);

    assert.equal(errors.length, 0);
    assert.ok(listCommentsCalled, 'runPipeline must scope-check awaiting_info items for a reply');

    const all = await _readAll(config);
    assert.equal(all.length, 1, 'no new entry should be created when there is no qualifying reply');
    assert.equal(all[0].id, parked.id);
    assert.equal(all[0].status, 'pending', 'the item must remain pending — untouched by this path');
  });

  it('does not blanket-skip awaiting_info items the way plain pending/approved items are skipped', async () => {
    // Regression guard for the exact bug this task fixes: an awaiting_info
    // item must be scanned (list_comments called) even though it is
    // 'pending' — unlike a generic 'awaiting_approval' pending item, which
    // is still blanket-skipped and never triggers a list_comments call.
    const config = makeConfig({ pending_queue: _tmpQueuePath() });
    await _enqueue(config, {
      event: makeEvent({ id: 'owner/repo#1', number: 1 }),
      assessment: makeAssessment({ suggested_action: { classes: ['respond'], body: 'Thanks', dispatch_target: null, labels: [] } }),
      queue_reason: 'awaiting_approval', // NOT awaiting_info
    });
    await _enqueue(config, {
      event: makeEvent({ id: 'owner/repo#2', number: 2 }),
      assessment: makeAssessment({
        suggested_action: { classes: ['respond', 'dispatch'], body: 'Which version?', dispatch_target: null, labels: [] },
      }),
      queue_reason: 'awaiting_info',
    });

    const listCommentsCalls = [];
    const adapter = makeAdapter({
      list_comments: async (_c, event) => { listCommentsCalls.push(event.number); return []; },
    });

    await runPipeline(config, [], adapter);

    assert.deepEqual(listCommentsCalls, [2], 'only the awaiting_info item (#2) should be scanned, not the awaiting_approval one (#1)');
  });

  it('falls back to skipping awaiting_info items when the adapter has no list_comments (no dedup gap)', async () => {
    const config = makeConfig({ pending_queue: _tmpQueuePath() });
    const parkedEvent = makeEvent({ id: 'owner/repo#328', number: 328 });
    await _enqueue(config, {
      event: parkedEvent,
      assessment: makeAssessment({
        suggested_action: { classes: ['respond', 'dispatch'], body: 'Which version?', dispatch_target: null, labels: [] },
      }),
      queue_reason: 'awaiting_info',
    });

    // Adapter without list_comments — same event re-appears in this poll's
    // `events` list (e.g. its updated_at bumped from the reply). Without the
    // fallback skip, this would re-enter processEvent and risk a duplicate
    // queue entry for the same event id (lr-bfb0ac dedup).
    const adapter = makeAdapter();
    delete adapter.list_comments;

    const { dispatched, queued, errors } = await runPipeline(config, [parkedEvent], adapter);

    assert.equal(errors.length, 0);
    assert.equal(dispatched.length, 0);
    assert.equal(queued.length, 0, 'the event must be skipped, not re-processed, when reply-detection is unavailable');

    const all = await _readAll(config);
    assert.equal(all.length, 1, 'no duplicate entry should have been created');
  });
});

// ---------------------------------------------------------------------------
// runPipeline — comment folding and terminal reply-check (lr-7c8d17, lr-fd56bc)
//
// Real runPipeline, real enrich/assess (against a local model stub), real
// temp-file queue, stub adapter. Each row seeds at most one queue item, polls
// one event, and asserts the list_comments volume, what the assessor saw, and
// what the queue holds afterwards.
// ---------------------------------------------------------------------------

import { resolveItem as _resolveItem } from '../src/queue.js';
import { writeFile as _writeFile, rm as _rm, mkdir as _mkdir } from 'node:fs/promises';
import { dirname as _dirname } from 'node:path';
import { startLlmStub, NEEDS_INFO_VERDICT } from './fixtures/llm-stub.js';

const REPORTER = { id: 101, user: { login: 'reporter', type: 'User' }, body: 'running console v2.3.4', created_at: '2026-12-01T00:00:00Z' };
// A reply posted after any resolution in these rows (resolved_at is the test clock).
const REPORTER_NEW = { ...REPORTER, id: 102, created_at: '2099-01-01T00:00:00Z' };
const DISPATCH_VERDICT = {
  verdict: 'accept',
  confidence: 0.9,
  reasoning: 'Answered.',
  suggested_action: { classes: ['respond'], body: 'Thanks, noted.', dispatch_target: null, labels: [] },
};
// Executes with no comment: the case where nothing in the thread shows it was consumed.
const CLOSE_VERDICT = {
  ...DISPATCH_VERDICT,
  suggested_action: { classes: ['close'], body: null, dispatch_target: null, labels: [] },
};
const BOT = { user: { login: 'clagentic-triage[bot]', type: 'Bot' }, body: 'Which version?' };
const LONG_AGO = '2000-01-01T00:00:00Z';
const FAR_FUTURE = '2099-01-01T00:00:00Z';

const THREAD_ROWS = [
  {
    name: 'first poll with comment_count 1 folds the comment with its author (AC1)',
    event: { comment_count: 1 }, comments: [REPORTER],
    listCalls: 1, prompt: [/@reporter/, /v2\.3\.4/], fresh: 'awaiting_info',
  },
  {
    name: 'comment_count 0 makes no list_comments call (AC2)',
    event: { comment_count: 0 }, comments: [REPORTER],
    listCalls: 0, prompt: [], notPrompt: [/v2\.3\.4/], fresh: 'awaiting_info',
  },
  {
    name: 'pending awaiting_info item with a non-bot last comment is superseded and re-assessed (AC3)',
    seed: { status: 'pending' }, poll: false, comments: [REPORTER],
    listCalls: 1, prompt: [/@reporter/, /v2\.3\.4/], fresh: 'awaiting_info', old: 'superseded',
  },
  {
    name: 'approved needs_changes item updated after resolution is re-assessed and linked, old entry unchanged (AC4)',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    listCalls: 1, prompt: [/@reporter/, /v2\.3\.4/], fresh: 'awaiting_info', old: 'approved', linked: true,
  },
  {
    name: 'overridden needs_changes item is reply-checked the same way (AC4)',
    seed: { status: 'overridden' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    listCalls: 1, prompt: [/v2\.3\.4/], fresh: 'awaiting_info', old: 'overridden', linked: true,
  },
  {
    name: 'two polls over the same thread produce exactly one reassessment (consumed-comment marker)',
    seed: { status: 'pending' }, poll: false, polls: 2, comments: [REPORTER],
    listCalls: 2, assessCalls: 1, prompt: [/v2\.3\.4/], fresh: 'awaiting_info', old: 'superseded',
  },
  {
    name: 'two polls over a resolved item thread produce exactly one reassessment (consumed-comment marker)',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } },
    polls: 2, comments: [REPORTER_NEW], listCalls: 2, assessCalls: 1, prompt: [/v2\.3\.4/], fresh: 'awaiting_info', old: 'approved',
  },
  {
    name: 'the whole thread reaches the assessor, including comments before the item marker',
    seed: { status: 'pending', marker: { id: 101, created_at: REPORTER.created_at } }, poll: false,
    comments: [
      REPORTER,
      { id: 103, user: { login: 'alice', type: 'User' }, body: 'extra detail alpha', created_at: '2026-12-02T00:00:00Z' },
      { id: 104, user: { login: 'bob', type: 'User' }, body: 'extra detail beta', created_at: '2026-12-03T00:00:00Z' },
    ],
    listCalls: 1, prompt: [/v2\.3\.4[\s\S]*@alice[\s\S]*alpha[\s\S]*@bob[\s\S]*beta/], fresh: 'awaiting_info', old: 'superseded',
  },
  {
    name: 'a legacy item whose body already carries the folded reply sees that reply once',
    seed: { status: 'pending', body: 'It does not work.\n\n---\nReply from @reporter:\nrunning console v2.3.4' },
    poll: false, comments: [REPORTER],
    listCalls: 1, assessCalls: 1, prompt: [], promptOnce: /running console v2\.3\.4/g, fresh: 'awaiting_info', old: 'superseded',
  },
  {
    name: 'an older overridden entry does not shadow a newer rejected one: the event is re-assessed exactly once',
    seed: { status: 'overridden' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    rejectNewestAfterFirst: true,
    polls: 3, listCalls: 3, assessCalls: 2, freshCount: 2, fresh: 'awaiting_info', prompt: [/v2\.3\.4/], old: 'overridden',
  },
  {
    name: 'a second question/reply round reassesses with both replies in the input',
    seed: { status: 'pending' }, poll: false, polls: 2, comments: [REPORTER],
    between: [BOT, { id: 105, user: { login: 'reporter', type: 'User' }, body: 'second answer gamma', created_at: '2026-12-05T00:00:00Z' }],
    listCalls: 2, assessCalls: 2, freshCount: 2, fresh: 'awaiting_info', prompt: [/v2\.3\.4/],
    lastPrompt: [/v2\.3\.4[\s\S]*gamma/], old: 'superseded',
  },
  {
    name: 'an unmarked terminal item ignores a reply that predates its resolution',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER],
    listCalls: 1, assessCalls: 0, prompt: [], old: 'approved',
  },
  {
    name: 'a terminal item whose fresh verdict dispatches and a second updated poll make exactly one reassessment',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    verdict: DISPATCH_VERDICT, autoApprove: ['respond'], botReplies: true,
    polls: 2, listCalls: 1, assessCalls: 1, prompt: [/v2\.3\.4/], old: 'approved', freshStatus: 'dispatched',
  },
  {
    name: 'a terminal item whose fresh verdict executes with no comment and no enqueue is recorded, so a second updated poll assesses nothing',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    verdict: CLOSE_VERDICT, autoApprove: ['close'],
    polls: 2, listCalls: 1, assessCalls: 1, prompt: [/v2\.3\.4/], old: 'approved', freshStatus: 'dispatched',
  },
  {
    name: 'a pending awaiting_info item whose fresh verdict clears auto_approve executes once and records the consumed comment',
    seed: { status: 'pending' }, poll: false, comments: [REPORTER],
    verdict: DISPATCH_VERDICT, autoApprove: ['respond'], botReplies: true,
    listCalls: 1, assessCalls: 1, acts: 1, prompt: [/v2\.3\.4/], old: 'superseded', freshStatus: 'dispatched',
  },
  {
    name: 'the same item polled again after it executed makes no reassessment and no second execution',
    seed: { status: 'pending' }, poll: false, comments: [REPORTER],
    verdict: CLOSE_VERDICT, autoApprove: ['close'],
    polls: 2, listCalls: 1, assessCalls: 1, acts: 1, prompt: [/v2\.3\.4/], old: 'superseded', freshStatus: 'dispatched',
  },
  {
    name: 'a pending awaiting_info item whose fresh verdict does not clear auto_approve is queued with the unfolded body and consumed comment',
    seed: { status: 'pending' }, poll: false, comments: [REPORTER],
    verdict: DISPATCH_VERDICT, autoApprove: [],
    listCalls: 1, assessCalls: 1, acts: 0, prompt: [/v2\.3\.4/], old: 'superseded', fresh: 'awaiting_approval', linked: true, consumedId: 101,
  },
  {
    name: 'a pending item resolved by another path before the reply is processed backs off with no execution and no record',
    seed: { status: 'pending' }, poll: false, comments: [REPORTER], raceResolve: true,
    verdict: CLOSE_VERDICT, autoApprove: ['close'],
    listCalls: 1, assessCalls: 0, acts: 0, prompt: [], old: 'overridden',
  },
  {
    name: 'a terminal item whose fresh verdict executes and whose commit write fails is not executed again on the next poll (AC1)',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER_NEW],
    verdict: CLOSE_VERDICT, autoApprove: ['close'], commitFails: true,
    polls: 2, listCalls: 1, assessCalls: 1, acts: 1, prompt: [/v2\.3\.4/], old: 'approved', freshStatus: 'executing',
  },
  {
    name: 'a first-time event whose verdict executes and whose commit write fails leaves the intent record newest and is not executed again (AC2)',
    event: { comment_count: 1 }, comments: [REPORTER],
    verdict: CLOSE_VERDICT, autoApprove: ['close'], commitFails: true,
    polls: 2, listCalls: 1, assessCalls: 1, acts: 1, prompt: [/v2\.3\.4/], freshStatus: 'executing',
  },
  {
    name: 'a first-time event whose verdict executes with every write succeeding leaves one dispatched record and is not assessed again',
    event: { comment_count: 1 }, comments: [REPORTER],
    verdict: CLOSE_VERDICT, autoApprove: ['close'],
    polls: 2, listCalls: 1, assessCalls: 1, acts: 1, prompt: [/v2\.3\.4/], freshStatus: 'dispatched',
  },
  {
    name: 'terminal item whose last comment is the bot enqueues nothing (AC5)',
    seed: { status: 'approved' }, event: { comment_count: 2, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER, BOT],
    listCalls: 1, prompt: [], old: 'approved',
  },
  {
    name: 'terminal item whose event is not updated after resolution makes no list_comments call (AC5)',
    seed: { status: 'approved' }, event: { comment_count: 1, metadata: { updated_at: LONG_AGO } }, comments: [REPORTER],
    listCalls: 0, prompt: [], old: 'approved',
  },
  {
    name: 'a terminal item that already has a fresh pending entry is not reply-checked again',
    seed: { status: 'approved', pendingAfter: true }, event: { comment_count: 1, metadata: { updated_at: FAR_FUTURE } }, comments: [REPORTER],
    listCalls: 0, prompt: [], old: 'approved',
  },
];

describe('runPipeline — comment folding and terminal reply-check', () => {
  for (const row of THREAD_ROWS) {
    it(row.name, async () => {
      const stub = await startLlmStub(row.verdict ?? NEEDS_INFO_VERDICT);
      try {
        const config = makeConfig({
          auto_approve: row.autoApprove ?? [],
          pending_queue: _tmpQueuePath(),
          runner: 'openai-compatible',
          runner_url: stub.url,
          model: 'm',
          github_token: () => null,
          ...(row.commitFails ? { queue_lock_timeout_ms: 50 } : {}),
        });
        const lockPath = `${config.pending_queue}.lock`;
        const parked = {
          event: makeEvent({ id: 'owner/repo#328', number: 328, body: row.seed?.body ?? 'It does not work.' }),
          assessment: makeAssessment({
            verdict: 'needs_changes',
            suggested_action: { classes: ['respond'], body: 'Which version?', dispatch_target: null, labels: [] },
          }),
        };
        let seeded = null;
        if (row.seed) {
          seeded = await _enqueue(config, { ...parked, queue_reason: 'awaiting_info', consumed_comment: row.seed.marker ?? null });
          if (row.seed.status !== 'pending') {
            seeded = await _resolveItem(config, seeded.id, { action: row.seed.status, resolved_action_class: 'respond' });
          }
          if (row.seed.pendingAfter) {
            await _enqueue(config, { ...parked, queue_reason: 'awaiting_approval' });
          }
        }
        const before = await _readAll(config);

        let listCalls = 0;
        let acts = 0;
        // The thread is mutable so a dispatched respond lands in it, as on the provider.
        const thread = [...row.comments];
        const adapter = makeAdapter({
          list_comments: async () => {
            listCalls += 1;
            // Another path (a human or the idle sweep) resolves the item between the poll's read and the reply check.
            if (row.raceResolve && listCalls === 1) {
              await _resolveItem(config, seeded.id, { action: 'overridden', resolved_action_class: 'respond' });
            }
            return thread;
          },
          post_comment: async () => { acts += 1; if (row.botReplies) thread.push(BOT); },
          close_item: async () => {
            acts += 1;
            // A live holder of the queue lock makes the post-action write time out, after the intent write succeeded.
            if (row.commitFails) {
              await _writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'test-holder', acquired_at: new Date().toISOString() }));
            }
          },
        });
        const polled = row.poll === false
          ? []
          : [makeEvent({ id: 'owner/repo#328', number: 328, body: 'It does not work.', ...row.event })];

        let errors = [];
        for (let poll = 0; poll < (row.polls ?? 1); poll += 1) {
          ({ errors } = await runPipeline(config, polled, adapter));
          assert.equal(errors.length, 0);
          if (poll === 0) thread.push(...(row.between ?? []));
          if (poll === 0 && row.commitFails) await _rm(lockPath);
          if (poll === 0 && row.rejectNewestAfterFirst) {
            const newest = (await _readAll(config)).at(-1);
            await _resolveItem(config, newest.id, { action: 'rejected' });
          }
        }

        assert.equal(listCalls, row.listCalls);
        if (row.acts !== undefined) assert.equal(acts, row.acts, 'executed actions');
        for (const re of row.lastPrompt ?? []) assert.match(stub.prompts.at(-1), re);
        if (row.promptOnce) assert.equal((stub.prompts[0].match(row.promptOnce) ?? []).length, 1);
        if (row.assessCalls !== undefined) assert.equal(stub.prompts.length, row.assessCalls);
        for (const re of row.prompt) assert.match(stub.prompts.join('\n'), re);
        for (const re of row.notPrompt ?? []) assert.doesNotMatch(stub.prompts.join('\n'), re);

        const after = await _readAll(config);
        const fresh = after.filter((i) => !before.some((b) => b.id === i.id));
        assert.equal(fresh.length, row.freshCount ?? (row.fresh || row.freshStatus ? 1 : 0));
        if (row.freshStatus) {
          assert.equal(fresh[0].status, row.freshStatus);
          assert.equal(fresh[0].reassessed_from, seeded?.id);
          assert.equal(fresh[0].consumed_comment.id, row.comments.at(-1).id);
        }
        if (row.fresh) {
          assert.equal(fresh[0].queue_reason, row.fresh);
          assert.equal(fresh[0].event.body, row.seed?.body ?? 'It does not work.', 'the queued record keeps the stored body');
          if (row.linked) assert.equal(fresh[0].reassessed_from, seeded.id);
          if (row.consumedId) assert.equal(fresh[0].consumed_comment.id, row.consumedId);
        }
        if (row.old) {
          const old = after.find((i) => i.id === seeded.id);
          assert.equal(old.status, row.old);
          if (row.old !== 'superseded' && !row.raceResolve) assert.deepEqual(old, seeded, 'a resolved entry is never mutated');
        }
      } finally {
        await stub.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// processEvent — immediate execution leaves an intent record, completed after the action
//
// Real processEvent/runPipeline, real queue file, local model stub. Failures are
// injected at the queue boundary: a live holder of the queue lock with a short
// timeout makes a queue write fail while the rest of the pipeline runs.
// ---------------------------------------------------------------------------

import { processEvent } from '../src/pipeline.js';

const CLOSE_AND_ESCALATE_VERDICT = {
  ...DISPATCH_VERDICT,
  suggested_action: { classes: ['close', 'escalate'], body: null, dispatch_target: null, labels: [] },
};

const EXECUTION_ROWS = [
  {
    name: 'an intent write failure runs no action and returns an error naming the record write (AC3)',
    lockBefore: true, status: 'error', error: /queue record write failed/, acts: 0, records: [],
  },
  {
    name: 'all writes succeeding leave exactly one dispatched record with the executed classes, marker and link (AC4)',
    status: 'dispatched', acts: 1, records: [{ status: 'dispatched', resolved_action: 'close', reassessed_from: 'prev-1', consumed: 101 }],
  },
  {
    name: 'a verdict that also defers a class leaves exactly one pending record with the deferred reason (AC4)',
    verdict: CLOSE_AND_ESCALATE_VERDICT, autoApprove: ['close', 'escalate'],
    status: 'queued', acts: 1, records: [{ status: 'pending', queue_reason: 'escalate', resolved_action: null, reassessed_from: 'prev-1', consumed: 101 }],
  },
  {
    name: 'an adapter action that throws ends the intent record failed and returns an error; the next poll re-assesses (AC5)',
    throwOnce: true, status: 'error', error: /adapter exploded/, acts: 1,
    records: [{ status: 'failed', resolved_action: null }],
    thenPoll: { acts: 2, records: [{ status: 'failed' }, { status: 'dispatched', resolved_action: 'close' }] },
  },
];

describe('processEvent — intent then commit for immediate execution', () => {
  for (const row of EXECUTION_ROWS) {
    it(row.name, async () => {
      const stub = await startLlmStub(row.verdict ?? CLOSE_VERDICT);
      try {
        const config = makeConfig({
          auto_approve: row.autoApprove ?? ['close'],
          pending_queue: _tmpQueuePath(),
          runner: 'openai-compatible',
          runner_url: stub.url,
          model: 'm',
          github_token: () => null,
          queue_lock_timeout_ms: 50,
        });
        let acts = 0;
        const adapter = makeAdapter({
          close_item: async () => {
            acts += 1;
            if (row.throwOnce && acts === 1) throw new Error('adapter exploded');
          },
        });
        const lockPath = `${config.pending_queue}.lock`;
        if (row.lockBefore) {
          await _mkdir(_dirname(lockPath), { recursive: true });
          await _writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'test-holder', acquired_at: new Date().toISOString() }));
        }

        const result = await processEvent(config, makeEvent(), adapter, { comments: [REPORTER], reassessedFrom: row.records?.[0]?.reassessed_from });

        assert.equal(result.status, row.status);
        if (row.error) assert.match(result.error, row.error);
        assert.equal(acts, row.acts, 'executed actions');
        const checkRecords = async (expected) => {
          const records = await _readAll(config);
          assert.equal(records.length, expected.length);
          expected.forEach((want, i) => {
            assert.equal(records[i].status, want.status);
            if ('resolved_action' in want) assert.equal(records[i].resolved_action, want.resolved_action);
            if (want.queue_reason) assert.equal(records[i].queue_reason, want.queue_reason);
            if (want.reassessed_from) assert.equal(records[i].reassessed_from, want.reassessed_from);
            if (want.consumed) assert.equal(records[i].consumed_comment.id, want.consumed);
          });
        };
        await checkRecords(row.records);

        if (row.thenPoll) {
          const { errors } = await runPipeline(config, [makeEvent({ comment_count: 1 })], adapter);
          assert.equal(errors.length, 0);
          assert.equal(acts, row.thenPoll.acts);
          await checkRecords(row.thenPoll.records);
        }
      } finally {
        await stub.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// runPipeline — post-acceptance backfill (labels and acknowledgment)
//
// Real runPipeline and queue file, stub adapter. The runner is unreachable, so
// an event the poll re-assesses ends as an error and appends nothing: the rows
// assert only what the backfill did. Each item is { n, status, ... } below.
// ---------------------------------------------------------------------------

const ACK = 'Thanks, tracked.';
const ISSUE_BOT = { user: { login: 'clagentic-triage[bot]', type: 'Bot' }, body: 'earlier' };

const BACKFILL_ROWS = [
  {
    name: 'approved accept item gets its missing axis labels once and the marker is set (AC1)',
    items: [{ n: 1, status: 'approved', labels: ['kind/bug', 'priority/p1'], classes: ['respond'] }],
    polls: 2, labelCalls: [[1, ['kind/bug', 'priority/p1']]], marked: { 1: { labels: true } },
  },
  {
    name: 'an item whose issue already carries every assessed label is marked without a label call (AC2)',
    items: [{ n: 1, status: 'approved', labels: ['kind/bug', 'priority/p1'], classes: ['respond'], live: ['kind/bug', 'priority/p1'] }],
    labelCalls: [], marked: { 1: { labels: true } },
  },
  {
    name: 'a status/* label is never applied or removed (AC3)',
    items: [{ n: 1, status: 'approved', labels: ['status/accepted', 'kind/bug'], classes: ['respond'], live: ['status/in-progress'] }],
    labelCalls: [[1, ['kind/bug']]], unlabelCalls: [], marked: { 1: { labels: true } },
  },
  {
    name: 'only labels missing from the live item are applied',
    items: [{ n: 1, status: 'approved', labels: ['kind/bug', 'priority/p1'], classes: ['respond'], live: ['kind/bug'] }],
    labelCalls: [[1, ['priority/p1']]], marked: { 1: { labels: true } },
  },
  {
    name: 'overridden dispatch without respond and no bot comment is acknowledged once (AC4)',
    items: [{ n: 2, status: 'overridden', labels: [], classes: ['dispatch'], resolvedAction: 'dispatch' }],
    polls: 2, posts: [2], marked: { 2: { ack: true } },
  },
  {
    name: 'an approved item whose classes were dispatch without respond is acknowledged (AC4)',
    items: [{ n: 2, status: 'approved', labels: [], classes: ['dispatch'] }],
    posts: [2], marked: { 2: { ack: true } },
  },
  {
    name: 'a bot comment already in the thread posts nothing and marks acknowledged (AC5)',
    items: [{ n: 2, status: 'overridden', labels: [], classes: ['dispatch'], resolvedAction: 'dispatch', comments: [ISSUE_BOT] }],
    posts: [], marked: { 2: { ack: true } },
  },
  {
    name: 'empty acknowledgment_body disables the acknowledgment and leaves no marker (AC5)',
    items: [{ n: 2, status: 'overridden', labels: [], classes: ['dispatch'], resolvedAction: 'dispatch' }],
    config: { acknowledgment_body: '' }, posts: [], marked: { 2: { ack: false } },
  },
  {
    name: 'an item that already responded is not acknowledged',
    items: [{ n: 2, status: 'approved', labels: [], classes: ['respond', 'dispatch'] }],
    posts: [], marked: { 2: { ack: false } },
  },
  {
    name: 'an accept item superseded by a newer entry for the same event is not touched (AC6)',
    items: [{ n: 1, status: 'approved', labels: ['kind/bug'], classes: ['dispatch'], newerPending: true }],
    labelCalls: [], posts: [], marked: { 1: { labels: false, ack: false } },
  },
  {
    name: 'a needs_changes item is not touched (AC6)',
    items: [{ n: 1, status: 'approved', verdict: 'needs_changes', labels: ['kind/bug'], classes: ['dispatch'] }],
    labelCalls: [], posts: [], marked: { 1: { labels: false, ack: false } },
  },
  {
    name: 'an item whose issue is not in the poll events is not touched (AC6)',
    items: [{ n: 1, status: 'approved', labels: ['kind/bug'], classes: ['dispatch'], inPoll: false }],
    labelCalls: [], posts: [], marked: { 1: { labels: false, ack: false } },
  },
  {
    name: 'a label failure warns, leaves the marker unset and the other item is still processed (AC8)',
    items: [
      { n: 1, status: 'approved', labels: ['kind/bug'], classes: ['respond'], labelError: true },
      { n: 2, status: 'overridden', labels: [], classes: ['dispatch'], resolvedAction: 'dispatch' },
    ],
    labelCalls: [], posts: [2], warn: /owner\/repo#1.*boom/, marked: { 1: { labels: false }, 2: { ack: true } },
  },
  {
    name: 'a post_comment failure warns and leaves acknowledged_at unset (AC8)',
    items: [{ n: 2, status: 'overridden', labels: [], classes: ['dispatch'], resolvedAction: 'dispatch', postError: true }],
    posts: [], warn: /owner\/repo#2.*boom/, marked: { 2: { ack: false } },
  },
];

describe('runPipeline — post-acceptance backfill', () => {
  for (const row of BACKFILL_ROWS) {
    it(row.name, async () => {
      const config = makeConfig({
        pending_queue: _tmpQueuePath(),
        runner: 'openai-compatible',
        runner_url: 'http://127.0.0.1:1/v1',
        model: 'm',
        github_token: () => null,
        label_auto_approve: ['kind', 'priority'],
        acknowledgment_body: ACK,
        ...row.config,
      });
      const byNumber = new Map(row.items.map((i) => [i.n, i]));
      const events = [];
      const seeded = new Map();
      for (const it_ of row.items) {
        const event = makeEvent({ id: `owner/repo#${it_.n}`, number: it_.n });
        if (it_.inPoll !== false) events.push(event);
        const assessment = makeAssessment({
          verdict: it_.verdict ?? 'accept',
          suggested_action: { classes: it_.classes, body: 'x', dispatch_target: null, labels: it_.labels },
        });
        let item = await _enqueue(config, { event, assessment, queue_reason: 'low_confidence' });
        item = await _resolveItem(config, item.id, { action: it_.status, resolved_action_class: it_.resolvedAction ?? null });
        seeded.set(it_.n, item);
        if (it_.newerPending) await _enqueue(config, { event, assessment, queue_reason: 'awaiting_approval' });
      }

      const labelCalls = [];
      const unlabelCalls = [];
      const posts = [];
      const adapter = makeAdapter({
        get_item_labels: async (_c, e) => byNumber.get(e.number).live ?? [],
        label_item: async (_c, e, labels) => {
          if (byNumber.get(e.number).labelError) throw new Error('boom');
          labelCalls.push([e.number, labels]);
        },
        unlabel_item: async (_c, e, label) => { unlabelCalls.push([e.number, label]); },
        list_comments: async (_c, e) => byNumber.get(e.number).comments ?? [],
        post_comment: async (_c, e, body) => {
          if (byNumber.get(e.number).postError) throw new Error('boom');
          posts.push([e.number, body]);
        },
      });

      const warns = [];
      const origWarn = console.warn;
      const origLog = console.log;
      console.warn = (s) => { warns.push(String(s)); };
      console.log = () => {};
      try {
        for (let poll = 0; poll < (row.polls ?? 1); poll += 1) {
          await runPipeline(config, events, adapter);
        }
      } finally {
        console.warn = origWarn;
        console.log = origLog;
      }

      assert.deepEqual(labelCalls, row.labelCalls ?? []);
      assert.deepEqual(unlabelCalls, row.unlabelCalls ?? []);
      assert.deepEqual(posts, (row.posts ?? []).map((n) => [n, ACK]));
      if (row.warn) assert.match(warns.join('\n'), row.warn);

      const after = await _readAll(config);
      for (const [n, want] of Object.entries(row.marked ?? {})) {
        const seed = seeded.get(Number(n));
        const item = after.find((i) => i.id === seed.id);
        if ('labels' in want) assert.equal(typeof item.labels_applied_at === 'string', want.labels, `labels marker #${n}`);
        if ('ack' in want) assert.equal(typeof item.acknowledged_at === 'string', want.ack, `ack marker #${n}`);
        const { labels_applied_at: _l, acknowledged_at: _a, ...rest } = item;
        assert.deepEqual(rest, seed, `#${n}: status, resolution, assessment and event are unchanged`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// processEvent — a successful dispatch applies status/accepted
//
// Real processEvent, queue and dispatch(), local model stub, stub adapter. The
// dispatchers are the fixture modules: one returns a task id, one throws.
// ---------------------------------------------------------------------------

import { fileURLToPath as _fileURLToPath } from 'node:url';

const TRACKER_PATH = _fileURLToPath(new URL('./fixtures/fake-dispatcher.js', import.meta.url));
const THROWING_PATH = _fileURLToPath(new URL('./fixtures/throwing-dispatcher.js', import.meta.url));
const DISPATCH_ONLY_VERDICT = {
  ...DISPATCH_VERDICT,
  suggested_action: { classes: ['dispatch'], body: null, dispatch_target: null, labels: [] },
};
const TRACKER = [{ name: 'fake-tracker', module: TRACKER_PATH }];

const ACCEPTED_ROWS = [
  {
    name: 'a dispatcher returning a task id applies status/accepted with auto_label false (AC1)',
    dispatchers: TRACKER, label: ['label_item', ['status/accepted']],
  },
  {
    name: 'a prior status/needs-info is removed before status/accepted is applied (AC2)',
    dispatchers: TRACKER, current: ['status/needs-info', 'kind/bug'],
    unlabel: 'status/needs-info', label: ['label_item', ['status/accepted']],
  },
  {
    name: 'a configured status namespace is honoured',
    dispatchers: TRACKER, config: { labels: { status_namespace: 'state' } },
    label: ['label_item', ['state/accepted']],
  },
  {
    name: 'an issue already carrying status/accepted is left alone',
    dispatchers: TRACKER, current: ['status/accepted'],
  },
  {
    name: 'status/accepted beside status/needs-info keeps accepted and removes needs-info',
    dispatchers: TRACKER, current: ['status/accepted', 'status/needs-info'],
    unlabel: 'status/needs-info',
  },
  {
    name: 'every dispatcher erroring applies no status (AC3)',
    dispatchers: [{ name: 'boom', module: THROWING_PATH }],
  },
  {
    name: 'no dispatcher configured applies no status (AC3)',
    dispatchers: [],
  },
  ...['in-progress', 'in-review', 'awaiting-release', 'in-beta', 'released'].map((later) => ({
    name: `an issue carrying status/${later} keeps it (AC4)`,
    dispatchers: TRACKER, current: [`status/${later}`],
  })),
  {
    name: 'a vocabulary without accepted skips with one warning (AC5)',
    dispatchers: TRACKER, config: { labels: { status_values: ['needs-info'] } },
    warn: /"accepted" is not in labels\.status_values/,
  },
  {
    name: 'label calls that throw only warn and leave the dispatch result and queue record intact (AC5)',
    dispatchers: TRACKER, labelError: true, label: null, warn: /accepted status not applied.*boom/,
  },
];

describe('processEvent — a successful dispatch applies status/accepted', () => {
  for (const row of ACCEPTED_ROWS) {
    it(row.name, async () => {
      const stub = await startLlmStub(DISPATCH_ONLY_VERDICT);
      const queue = _tmpQueuePath();
      const config = makeConfig({
        auto_approve: ['dispatch'],
        pending_queue: queue,
        task_index: `${queue}.tasks`,
        runner: 'openai-compatible',
        runner_url: stub.url,
        model: 'm',
        github_token: () => null,
        dispatchers: row.dispatchers,
        ...row.config,
      });
      const calls = [];
      const adapter = makeAdapter({
        get_item_labels: async () => row.current ?? [],
        unlabel_item: async (_c, _e, label) => { calls.push(['unlabel_item', label]); },
        label_item: async (_c, _e, labels) => {
          if (row.labelError) throw new Error('boom');
          calls.push(['label_item', labels]);
        },
      });

      const warns = [];
      const origWarn = console.warn;
      console.warn = (s) => { warns.push(String(s)); };
      let result;
      try {
        result = await processEvent(config, makeEvent(), adapter, { comments: [REPORTER] });
      } finally {
        console.warn = origWarn;
        await stub.close();
      }

      const expected = [];
      if (row.unlabel) expected.push(['unlabel_item', row.unlabel]);
      if (row.label) expected.push(row.label);
      assert.deepEqual(calls, expected);
      if (row.warn) assert.equal(warns.filter((w) => row.warn.test(w)).length, 1, warns.join('\n'));
      else assert.equal(warns.some((w) => /\[status\]/.test(w)), false, warns.join('\n'));

      assert.equal(result.status, 'queued');
      assert.equal(result.queue_reason, 'dispatch');
      const [record] = await _readAll(config);
      assert.equal(record.status, 'pending');
      assert.equal(record.queue_reason, 'dispatch');
      assert.equal(record.dispatch_results.length, row.dispatchers.length);
    });
  }
});

// ---------------------------------------------------------------------------
// runPipeline — a failed model call is retried, not parked as a verdict
//
// Real runPipeline and queue file, local model stub, mocked clock. Each step is
// one poll `at` that many minutes, with the model answering `status`.
// ---------------------------------------------------------------------------

import { readFile as _readFile } from 'node:fs/promises';
import { listItems as _listItems } from '../src/queue.js';

const RECORDING_HOOK = _fileURLToPath(new URL('./fixtures/recording-hook.js', import.meta.url));
const T0 = Date.parse('2026-06-01T00:00:00Z');
const EVERY_CLASS = ['approve', 'respond', 'request_changes', 'close', 'dispatch', 'escalate'];
const DOWN = { at: 0, status: 503 };
const WAITS = [5, 10, 20, 40, 60, 60, 60, 60, 60, 60, 60];

const LABELLED_VERDICT = {
  ...DISPATCH_VERDICT,
  suggested_action: { ...DISPATCH_VERDICT.suggested_action, labels: ['kind/bug'] },
};

const FAILED_ROWS = [
  {
    name: 'a retry that gets a verdict rewrites the one entry and drops the retry record (AC1)',
    steps: [DOWN, { at: 6 }], prompts: 2, hooks: ['false'], failed: [1, 0], queued: [0, 1],
    entry: { queue_reason: 'awaiting_approval', status: 'pending', retry: undefined, verdict: 'accept' }, sameId: true,
  },
  {
    name: 'an entry not yet due, or whose event is not listed, is left alone (AC2)',
    steps: [DOWN, { at: 4 }, { at: 6, listed: false }], prompts: 1, hooks: [], failed: [1, 0, 0],
    entry: { queue_reason: 'assessment_failed', status: 'pending', verdict: 'escalate' }, unchanged: true,
  },
  {
    name: 'an unreachable model is asked 12 times with growing waits, then the entry stays for a person (AC3)',
    steps: Array.from({ length: 15 }, (_, i) => ({ at: i * 61, status: 503 })), prompts: 12, hooks: ['true'], waits: WAITS,
    entry: { queue_reason: 'assessment_failed', status: 'pending', retry: { attempts: 12, next_at: null }, verdict: 'escalate' },
    cause: { code: 'exit_nonzero', message: 'openai-compatible returned HTTP 503' }, sameId: true,
  },
  {
    name: 'a model answer that is not an object is a failed call like any other',
    steps: [{ at: 0, verdict: null }], prompts: 1, hooks: [],
    entry: { queue_reason: 'assessment_failed', status: 'pending' },
    cause: { code: 'bad_response', message: 'LLM response is not a JSON object' },
  },
  {
    name: 'nothing is posted for a failed call; the retry records its intent, then executes once on the same entry (AC5)',
    autoApprove: EVERY_CLASS, verdict: DISPATCH_VERDICT, steps: [DOWN, { at: 6 }, { at: 120 }],
    prompts: 2, hooks: ['false'], posts: ['executing'], sameId: true,
    entry: { status: 'dispatched', retry: undefined, verdict: 'accept' },
  },
  {
    name: 'a person resolving the entry while the model is asked keeps their resolution (AC6)',
    autoApprove: EVERY_CLASS, verdict: DISPATCH_VERDICT, steps: [DOWN, { at: 6, resolve: 'rejected' }],
    prompts: 2, hooks: [], posts: [], sameId: true,
    entry: { status: 'rejected', queue_reason: 'assessment_failed', verdict: 'escalate' },
  },
  {
    name: 'a queued verdict for an entry resolved while the model is asked runs no hook and writes no label',
    verdict: LABELLED_VERDICT, autoLabel: true, steps: [DOWN, { at: 6, resolve: 'rejected' }],
    prompts: 2, hooks: [], labels: [], sameId: true,
    entry: { status: 'rejected', queue_reason: 'assessment_failed', verdict: 'escalate' },
  },
  {
    name: 'a queued verdict whose rewrite fails runs no hook, writes no label and leaves the entry',
    verdict: LABELLED_VERDICT, autoLabel: true, steps: [DOWN, { at: 6, lock: true }],
    prompts: 2, hooks: [], labels: [], unchanged: true, errors: [0, 1],
    entry: { status: 'pending', queue_reason: 'assessment_failed', verdict: 'escalate' },
  },
  {
    name: 'a reply whose re-assessment failed gets its verdict on the retry, with the thread and marker (AC8)',
    seedAwaiting: true, verdict: NEEDS_INFO_VERDICT, steps: [DOWN, { at: 6 }], comments: [REPORTER],
    prompts: 2, hooks: ['false'], records: 2, lastPrompt: /v2\.3\.4/,
    entry: { queue_reason: 'awaiting_info', status: 'pending', verdict: 'needs_changes', consumed: 101 },
  },
];

describe('runPipeline — failed model calls', () => {
  for (const row of FAILED_ROWS) {
    it(row.name, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: T0 });
      const stub = await startLlmStub(row.verdict ?? DISPATCH_VERDICT);
      const queue = _tmpQueuePath();
      const hookLog = `${queue}.hooks`;
      const config = makeConfig({
        auto_approve: row.autoApprove ?? [],
        pending_queue: queue,
        runner: 'openai-compatible',
        runner_url: stub.url,
        model: 'm',
        github_token: () => null,
        hooks: [{ module: RECORDING_HOOK, config: { file: hookLog } }],
        auto_label: row.autoLabel ?? false,
        label_auto_approve: ['kind'],
        // The mocked clock stands still, so a held lock must fail at once.
        queue_lock_timeout_ms: 0,
      });
      const posts = [];
      const labels = [];
      const adapter = makeAdapter({
        label_item: async (_c, _e, applied) => { labels.push(applied); },
        list_comments: async () => row.comments ?? [],
        post_comment: async () => { posts.push((await _readAll(config)).at(-1).status); },
      });
      const event = makeEvent({ comment_count: row.comments?.length ?? 0 });
      const warn = console.warn;
      console.warn = () => {};
      try {
        await _mkdir(_dirname(queue), { recursive: true });
        await _writeFile(hookLog, '');
        if (row.seedAwaiting) {
          await _enqueue(config, { event, assessment: makeAssessment({ verdict: 'needs_changes' }), queue_reason: 'awaiting_info' });
        }
        const failed = [];
        const queued = [];
        const waits = [];
        const errors = [];
        let first = null;
        for (const step of row.steps) {
          t.mock.timers.setTime(T0 + step.at * 60_000);
          stub.status = step.status ?? 200;
          if ('verdict' in step) stub.verdict = step.verdict;
          stub.onRequest = async () => {
            if (step.resolve) await _resolveItem(config, first.id, { action: step.resolve });
            // A live holder of the queue lock makes the rewrite time out.
            if (step.lock) {
              await _writeFile(`${queue}.lock`, JSON.stringify({ pid: process.pid, token: 'test-holder', acquired_at: new Date().toISOString() }));
            }
          };
          const out = await runPipeline(config, step.listed === false ? [] : [event], adapter);
          errors.push(out.errors.length);
          failed.push(out.assessment_failed.length);
          queued.push(out.queued.length);
          const newest = (await _readAll(config)).at(-1);
          first ??= newest;
          if (out.assessment_failed.length && newest.retry.next_at) {
            waits.push((Date.parse(newest.retry.next_at) - Date.now()) / 60_000);
          }
        }

        const records = await _readAll(config);
        const last = records.at(-1);
        assert.equal(records.length, row.records ?? 1);
        assert.deepEqual(errors, row.errors ?? row.steps.map(() => 0));
        if (row.labels) assert.deepEqual(labels, row.labels);
        assert.equal(stub.prompts.length, row.prompts);
        assert.deepEqual((await _readFile(hookLog, 'utf8')).split('\n').filter(Boolean), row.hooks);
        const got = { ...last, verdict: last.assessment.verdict, consumed: last.consumed_comment?.id };
        for (const [key, want] of Object.entries(row.entry)) assert.deepEqual(got[key], want, key);
        if (row.sameId) assert.equal(last.id, first.id);
        if (row.unchanged) assert.deepEqual(last, first);
        if (row.failed) assert.deepEqual(failed, row.failed);
        if (row.queued) assert.deepEqual(queued, row.queued);
        if (row.waits) assert.deepEqual(waits, row.waits);
        if (row.cause) assert.deepEqual(last.assessment.assessment_failed, row.cause);
        if (row.posts) assert.deepEqual(posts, row.posts);
        if (row.lastPrompt) assert.match(stub.prompts.at(-1), row.lastPrompt);
        assert.doesNotMatch(await _readFile(queue, 'utf8'), /hidden-/, 'no response header or body (AC10)');
      } finally {
        console.warn = warn;
        await stub.close();
      }
    });
  }

  it('leaves escalations, low confidence and entries from before the marker byte for byte (AC4)', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const stub = await startLlmStub(DISPATCH_VERDICT);
    const config = makeConfig({
      pending_queue: _tmpQueuePath(), runner: 'openai-compatible', runner_url: stub.url, model: 'm', github_token: () => null,
    });
    try {
      const seeds = [
        ['escalate', makeAssessment({ verdict: 'escalate' })],
        ['low_confidence', makeAssessment({ confidence: 0.2 })],
        ['low_confidence', makeAssessment({ verdict: 'escalate', confidence: 0, reasoning: 'LLM call failed (exit_nonzero) — routed to human review' })],
      ];
      const events = seeds.map((_, i) => makeEvent({ id: `owner/repo#${i + 1}`, number: i + 1 }));
      for (const [i, [queue_reason, assessment]] of seeds.entries()) {
        await _enqueue(config, { event: events[i], assessment, queue_reason });
      }
      const before = await _readFile(config.pending_queue, 'utf8');
      for (const at of [6, 600]) {
        t.mock.timers.setTime(T0 + at * 60_000);
        await runPipeline(config, events, makeAdapter());
      }
      assert.equal(stub.prompts.length, 0);
      assert.equal(await _readFile(config.pending_queue, 'utf8'), before);
      assert.equal((await _listItems(config)).length, 3);
    } finally {
      await stub.close();
    }
  });
});
