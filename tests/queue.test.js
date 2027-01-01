/**
 * Tests for src/queue.js
 *
 * Uses os.tmpdir() for all file paths — never writes to the project directory.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, mkdir, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';

import { enqueue, readAll, listItems, resolveItem, markItem, completeItem, rewriteFailedItem, getLifecycleState, QueueError } from '../src/queue.js';

const WRITER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'queue-writer.mjs');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a unique temp directory path for each test without creating it.
 * Tests create their own subdirs via enqueue/writeLines.
 */
function tmpQueuePath() {
  const unique = randomBytes(6).toString('hex');
  return join(tmpdir(), `triage-queue-test-${unique}`, 'pending.jsonl');
}

function makeConfig(queuePath) {
  return { pending_queue: queuePath };
}

function makeEvent(id = 'evt-1') {
  return { id, title: `Test event ${id}`, type: 'issue', repo: 'example/repo' };
}

function makeAssessment(verdict = 'off_topic', confidence = 0.9) {
  return {
    verdict,
    confidence,
    suggested_action: { class: 'close', body: 'Closing as off-topic.' },
    assessed_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('enqueue', () => {
  test('creates file and returns item with id and queued_at', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, {
      event: makeEvent(),
      assessment: makeAssessment(),
      queue_reason: 'awaiting_approval',
    });

    assert.ok(typeof item.id === 'string' && item.id.length > 0, 'item.id should be a non-empty string');
    assert.ok(typeof item.queued_at === 'string', 'item.queued_at should be a string');
    assert.doesNotThrow(() => new Date(item.queued_at), 'item.queued_at should be a valid ISO timestamp');
    assert.equal(item.status, 'pending');
    assert.equal(item.queue_reason, 'awaiting_approval');
    assert.equal(item.resolved_at, null);
    assert.equal(item.resolved_action, null);
    assert.ok(existsSync(config.pending_queue), 'queue file should exist after enqueue');
  });

  test('creates parent directories if they do not exist', async () => {
    // Use a deeply nested path that does not exist
    const base = join(tmpdir(), `triage-deep-${randomBytes(6).toString('hex')}`);
    const config = makeConfig(join(base, 'nested', 'dir', 'pending.jsonl'));

    await enqueue(config, {
      event: makeEvent(),
      assessment: makeAssessment(),
      queue_reason: 'escalate',
    });

    assert.ok(existsSync(config.pending_queue), 'queue file should exist after deep enqueue');
  });

  test('appends multiple items as separate JSONL lines', async () => {
    const config = makeConfig(tmpQueuePath());

    await enqueue(config, { event: makeEvent('e1'), assessment: makeAssessment(), queue_reason: 'dispatch' });
    await enqueue(config, { event: makeEvent('e2'), assessment: makeAssessment(), queue_reason: 'escalate' });
    await enqueue(config, { event: makeEvent('e3'), assessment: makeAssessment(), queue_reason: 'low_confidence' });

    const raw = await readFile(config.pending_queue, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 3, 'should have 3 JSONL lines');

    const parsed = lines.map((l) => JSON.parse(l));
    const ids = parsed.map((item) => item.event.id);
    assert.deepEqual(ids, ['e1', 'e2', 'e3']);
  });
});

describe('readAll', () => {
  test('returns empty array when file does not exist', async () => {
    const config = makeConfig(tmpQueuePath());
    const items = await readAll(config);
    assert.deepEqual(items, []);
  });

  test('returns all items in order (oldest first)', async () => {
    const config = makeConfig(tmpQueuePath());

    await enqueue(config, { event: makeEvent('a'), assessment: makeAssessment(), queue_reason: 'awaiting_approval' });
    await enqueue(config, { event: makeEvent('b'), assessment: makeAssessment(), queue_reason: 'low_confidence' });

    const items = await readAll(config);
    assert.equal(items.length, 2);
    assert.equal(items[0].event.id, 'a');
    assert.equal(items[1].event.id, 'b');
  });
});

describe('listItems', () => {
  test('returns only pending items by default', async () => {
    const config = makeConfig(tmpQueuePath());

    const item1 = await enqueue(config, { event: makeEvent('x'), assessment: makeAssessment(), queue_reason: 'dispatch' });
    const item2 = await enqueue(config, { event: makeEvent('y'), assessment: makeAssessment(), queue_reason: 'escalate' });

    // Manually resolve item2 by calling resolveItem
    await resolveItem(config, item2.id, { action: 'approved' });

    const pending = await listItems(config);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, item1.id);
  });

  test('filters by provided status array', async () => {
    const config = makeConfig(tmpQueuePath());

    const item1 = await enqueue(config, { event: makeEvent('p'), assessment: makeAssessment(), queue_reason: 'low_confidence' });
    const item2 = await enqueue(config, { event: makeEvent('q'), assessment: makeAssessment(), queue_reason: 'awaiting_approval' });

    await resolveItem(config, item1.id, { action: 'rejected' });
    await resolveItem(config, item2.id, { action: 'approved' });

    const rejected = await listItems(config, { status: ['rejected'] });
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].id, item1.id);

    const both = await listItems(config, { status: ['rejected', 'approved'] });
    assert.equal(both.length, 2);
  });

  test('returns empty array when no items match the filter', async () => {
    const config = makeConfig(tmpQueuePath());
    const items = await listItems(config, { status: ['approved'] });
    assert.deepEqual(items, []);
  });
});

describe('resolveItem', () => {
  test('marks a pending item as approved', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'awaiting_approval' });

    const updated = await resolveItem(config, item.id, { action: 'approved' });

    assert.equal(updated.id, item.id);
    assert.equal(updated.status, 'approved');
    assert.ok(typeof updated.resolved_at === 'string', 'resolved_at should be set');
    assert.doesNotThrow(() => new Date(updated.resolved_at));
    assert.equal(updated.resolved_action, null);
  });

  test('marks a pending item as rejected', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'low_confidence' });

    const updated = await resolveItem(config, item.id, { action: 'rejected' });
    assert.equal(updated.status, 'rejected');
  });

  test('stores resolved_action_class when action is overridden', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'awaiting_approval' });

    const updated = await resolveItem(config, item.id, { action: 'overridden', resolved_action_class: 'respond' });
    assert.equal(updated.status, 'overridden');
    assert.equal(updated.resolved_action, 'respond');
  });

  test('persists the update so subsequent reads reflect the new status', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'dispatch' });

    await resolveItem(config, item.id, { action: 'approved' });

    const all = await readAll(config);
    assert.equal(all.length, 1);
    assert.equal(all[0].status, 'approved');
  });

  test('throws QueueError with code not_found when id does not exist', async () => {
    const config = makeConfig(tmpQueuePath());

    await assert.rejects(
      () => resolveItem(config, 'nonexistent-id', { action: 'approved' }),
      (err) => {
        assert.ok(err instanceof QueueError, 'should be QueueError');
        assert.equal(err.code, 'not_found');
        return true;
      },
    );
  });

  test('throws QueueError with code already_resolved when item is not pending', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'escalate' });

    // First resolve succeeds
    await resolveItem(config, item.id, { action: 'approved' });

    // Second resolve should throw
    await assert.rejects(
      () => resolveItem(config, item.id, { action: 'rejected' }),
      (err) => {
        assert.ok(err instanceof QueueError, 'should be QueueError');
        assert.equal(err.code, 'already_resolved');
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// Cross-process write lock and atomic rewrites
// ---------------------------------------------------------------------------

function runWriter(mode, queuePath, count) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRITER, mode, queuePath, String(count)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${mode} writer exited ${code}: ${stderr}`))));
  });
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.on('close', resolve));
  return child.pid;
}

describe('queue write lock', () => {
  test('AC1: two writer processes lose no enqueue, resolution or marker', async () => {
    const queuePath = tmpQueuePath();
    const n = 25;

    await Promise.all([runWriter('enqueue', queuePath, n), runWriter('resolve', queuePath, n)]);

    const raw = (await readFile(queuePath, 'utf8')).split('\n').filter((l) => l.length > 0);
    assert.equal(raw.length, n, 'every enqueued item is present');
    const items = raw.map((l) => JSON.parse(l));
    assert.equal(items.filter((i) => i.status === 'approved').length, n, 'every resolution is present');
    assert.equal(items.filter((i) => typeof i.acknowledged_at === 'string').length, n, 'every marker is present');
    assert.equal(existsSync(`${queuePath}.lock`), false, 'lock released');
  });

  const lockCases = [
    {
      name: 'AC2: a lock left by a dead process is broken with a warning',
      lock: async () => ({ pid: await deadPid(), acquired_at: new Date().toISOString() }),
      cfg: {},
      expectOk: true,
    },
    {
      name: 'AC2: a live-owner lock older than the stale threshold is broken',
      lock: async () => ({ pid: process.pid, acquired_at: new Date(Date.now() - 60000).toISOString() }),
      cfg: { queue_lock_stale_ms: 1000 },
      expectOk: true,
    },
    {
      name: 'AC3: a live lock held past the timeout throws lock_timeout and writes nothing',
      lock: async () => ({ pid: process.pid, acquired_at: new Date().toISOString() }),
      cfg: { queue_lock_timeout_ms: 150 },
      expectOk: false,
    },
  ];

  for (const c of lockCases) {
    test(c.name, async (t) => {
      const queuePath = tmpQueuePath();
      const lockPath = `${queuePath}.lock`;
      await mkdir(dirname(queuePath), { recursive: true });
      await writeFile(lockPath, JSON.stringify(await c.lock()), 'utf8');
      const warn = t.mock.method(console, 'warn', () => {});
      const config = { ...makeConfig(queuePath), ...c.cfg };
      const call = () => enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'dispatch' });

      if (c.expectOk) {
        await call();
        assert.equal((await readAll(config)).length, 1);
        assert.ok(warn.mock.calls.some((m) => String(m.arguments[0]).includes(lockPath)), 'warning names the lock');
        assert.equal(existsSync(lockPath), false, 'lock released after the write');
      } else {
        await assert.rejects(call, (err) => {
          assert.ok(err instanceof QueueError);
          assert.equal(err.code, 'lock_timeout');
          assert.ok(err.message.includes(lockPath), 'message names the lock path');
          return true;
        });
        assert.equal(existsSync(queuePath), false, 'nothing written');
        assert.equal(existsSync(lockPath), true, 'the other holder keeps its lock');
      }
    });
  }

  test('a lock won after a long wait is not broken while its owner is alive and within the stale window', async (t) => {
    const queuePath = tmpQueuePath();
    const lockPath = `${queuePath}.lock`;
    const config = { ...makeConfig(queuePath), queue_lock_timeout_ms: 5000, queue_lock_stale_ms: 10000 };
    const target = await enqueue(config, { event: makeEvent('t'), assessment: makeAssessment(), queue_reason: 'dispatch' });
    // A large queue makes the locked read-modify-write last long enough to observe.
    const filler = JSON.stringify({ ...target, id: 'filler', event: { ...target.event, title: 'x'.repeat(400) } });
    await writeFile(queuePath, `${filler}\n`.repeat(20000) + JSON.stringify(target) + '\n', { flag: 'a' });
    t.mock.method(console, 'warn', () => {});

    // An external holder is released after 300ms, so the waiter spends 300ms waiting before it wins.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() }), 'utf8');
    setTimeout(() => rm(lockPath, { force: true }), 300);
    const marking = markItem(config, target.id, { acknowledged_at: new Date().toISOString() });

    let ownedAgeMs = null;
    const giveUpAt = Date.now() + 5000;
    while (ownedAgeMs === null && Date.now() < giveUpAt) {
      const raw = await readFile(lockPath, 'utf8').catch(() => '');
      let info = null;
      try { info = JSON.parse(raw); } catch { /* lock absent or mid-write */ }
      if (info?.token) ownedAgeMs = Date.now() - Date.parse(info.acquired_at);
      else await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await marking;

    assert.notEqual(ownedAgeMs, null, 'the waiter acquired the lock');
    assert.ok(ownedAgeMs < 150, `the acquired lock was stamped at acquisition, not before the wait (age ${ownedAgeMs}ms)`);
  });

  test('AC4: a throw inside the lock releases it and propagates the original error', async () => {
    const config = makeConfig(tmpQueuePath());
    const item = await enqueue(config, { event: makeEvent(), assessment: makeAssessment(), queue_reason: 'escalate' });
    await resolveItem(config, item.id, { action: 'approved' });

    await assert.rejects(
      () => resolveItem(config, item.id, { action: 'rejected' }),
      (err) => err instanceof QueueError && err.code === 'already_resolved',
    );
    assert.equal(existsSync(`${config.pending_queue}.lock`), false);
  });

  test('AC5: readers see a whole file during rewrites, and no temp file is left', async () => {
    const config = makeConfig(tmpQueuePath());
    const ids = [];
    for (let i = 0; i < 30; i++) {
      ids.push((await enqueue(config, { event: makeEvent(`e${i}`), assessment: makeAssessment(), queue_reason: 'dispatch' })).id);
    }

    let writing = true;
    const writer = (async () => {
      try {
        for (let round = 0; round < 15; round++) {
          await markItem(config, ids[round], { acknowledged_at: new Date().toISOString() });
        }
      } finally {
        writing = false;
      }
    })();
    const counts = [];
    const deadline = Date.now() + 5000;
    while (writing && Date.now() < deadline) {
      counts.push((await readAll(config)).length);
    }
    if (writing) {
      writer.catch(() => {});
      assert.fail('AC5 writer did not finish within 5000ms while readers were polling');
    }
    await writer;

    assert.ok(counts.length > 0);
    assert.ok(counts.every((c) => c === 30), `every read saw all 30 items, got ${[...new Set(counts)]}`);
    const leftovers = (await readdir(dirname(config.pending_queue))).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});

describe('QueueError', () => {
  test('has name QueueError and exposes code', () => {
    const e = new QueueError('test message', 'test_code');
    assert.equal(e.name, 'QueueError');
    assert.equal(e.code, 'test_code');
    assert.equal(e.message, 'test message');
    assert.ok(e instanceof Error);
  });
});

// ---------------------------------------------------------------------------
// Record re-validation on load
// ---------------------------------------------------------------------------

describe('readAll record validation', () => {
  test('silently skips a malformed record (missing id)', async () => {
    const config = makeConfig(tmpQueuePath());

    // Write one malformed record directly (missing id) and confirm it is skipped.
    const bad = {
      // id intentionally omitted
      queued_at: new Date().toISOString(),
      queue_reason: 'awaiting_approval',
      event: { id: 'e-bad', title: 'Bad', type: 'issue', repo: 'example/repo' },
      assessment: { verdict: 'off_topic', confidence: 0.9 },
      status: 'pending',
      resolved_at: null,
      resolved_action: null,
      dispatch_results: null,
    };

    await mkdir(dirname(config.pending_queue), { recursive: true });
    await writeFile(config.pending_queue, JSON.stringify(bad) + '\n', 'utf8');

    const items = await readAll(config);
    assert.deepEqual(items, [], 'malformed record should be skipped, returning empty array');
  });

  test('returns only valid records when the queue contains a mix of good and bad', async () => {
    const config = makeConfig(tmpQueuePath());

    // Write two records: one valid (via enqueue), one malformed (via direct write).
    const good = await enqueue(config, {
      event: { ...makeEvent('good-1'), repo: 'example/repo' },
      assessment: makeAssessment(),
      queue_reason: 'awaiting_approval',
    });

    // Append a bad record: assessment.confidence is out of range.
    const bad = {
      id: 'bad-record-1',
      queued_at: new Date().toISOString(),
      queue_reason: 'low_confidence',
      event: { id: 'e-bad', title: 'Bad', type: 'issue', repo: 'example/repo' },
      assessment: { verdict: 'spam', confidence: 2.5 },
      status: 'pending',
      resolved_at: null,
      resolved_action: null,
      dispatch_results: null,
    };
    await writeFile(config.pending_queue, JSON.stringify(bad) + '\n', { flag: 'a', encoding: 'utf8' });

    const items = await readAll(config);
    assert.equal(items.length, 1, 'only the valid record should be returned');
    assert.equal(items[0].id, good.id);
  });
});

// ---------------------------------------------------------------------------
// Rewrites carry corrupt lines through byte-for-byte
// ---------------------------------------------------------------------------

describe('rewrites keep skipped lines', () => {
  const TRUNCATED = '{"id":"trunc-1","event":{"repo":"example/re';
  const INVALID = JSON.stringify({ id: 'inv-1', queued_at: 'x', event: { repo: 'example/repo' }, assessment: { verdict: 'spam', confidence: 9 } });

  function record(id) {
    return {
      id, queued_at: '2026-01-01T00:00:00.000Z', queue_reason: 'awaiting_approval',
      event: makeEvent(id), assessment: makeAssessment(), status: 'pending',
      resolved_at: null, resolved_action: null, dispatch_results: null,
    };
  }

  async function seed() {
    const config = makeConfig(tmpQueuePath());
    await mkdir(dirname(config.pending_queue), { recursive: true });
    const a = record('rec-a');
    const b = record('rec-b');
    await writeFile(
      config.pending_queue,
      [JSON.stringify(a), TRUNCATED, INVALID, JSON.stringify(b)].join('\n') + '\n',
      'utf8',
    );
    return config;
  }

  const rows = [
    ['AC1 resolveItem', (c) => resolveItem(c, 'rec-a', { action: 'approved' }), 0],
    ['AC2 markItem', (c) => markItem(c, 'rec-b', { labels_applied_at: '2026-02-02T00:00:00.000Z' }), 3],
  ];

  for (const [name, run, changedAt] of rows) {
    test(`${name}: both skipped lines survive byte-for-byte in original order`, async () => {
      const config = await seed();
      const updated = await run(config);
      const lines = (await readFile(config.pending_queue, 'utf8')).split('\n');
      assert.equal(lines.length, 5);
      assert.equal(lines[4], '');
      assert.equal(lines[1], TRUNCATED);
      assert.equal(lines[2], INVALID);
      assert.deepEqual(JSON.parse(lines[changedAt]), updated);
    });
  }

  test('AC3: readAll and listItems return only the valid records and still warn', async (t) => {
    const config = await seed();
    const warn = t.mock.method(console, 'warn', () => {});
    assert.deepEqual((await readAll(config)).map((i) => i.id), ['rec-a', 'rec-b']);
    assert.deepEqual((await listItems(config)).map((i) => i.id), ['rec-a', 'rec-b']);
    assert.equal(warn.mock.callCount(), 4);
  });
});

// ---------------------------------------------------------------------------
// completeItem: finishing an 'executing' intent record in place
// ---------------------------------------------------------------------------

describe('completeItem', () => {
  const MARKER = { id: 7, created_at: '2026-01-01T00:00:00Z' };
  const rows = [
    {
      name: 'dispatched keeps the marker and link, records the executed classes and resolves now',
      done: { status: 'dispatched', resolved_action: 'respond,close', labels_applied_at: '2026-02-02T00:00:00.000Z' },
      expect: { status: 'dispatched', resolved_action: 'respond,close', queue_reason: null, labels_applied_at: '2026-02-02T00:00:00.000Z' },
    },
    {
      name: 'pending becomes the deferred item: reason and results set, resolved_at cleared, intent action dropped',
      done: { status: 'pending', queue_reason: 'dispatch', dispatch_results: [{ name: 'hook' }] },
      expect: { status: 'pending', resolved_action: null, resolved_at: null, queue_reason: 'dispatch', dispatch_results: [{ name: 'hook' }] },
    },
    {
      name: 'failed is terminal and records no executed action',
      done: { status: 'failed' },
      expect: { status: 'failed', resolved_action: null, queue_reason: null },
    },
  ];

  async function seedIntent() {
    const config = makeConfig(tmpQueuePath());
    const intent = await enqueue(config, {
      event: makeEvent(), assessment: makeAssessment(), queue_reason: null,
      reassessed_from: 'old-1', consumed_comment: MARKER, resolved_status: 'executing', resolved_action: 'respond,close',
    });
    return { config, intent };
  }

  for (const row of rows) {
    test(row.name, async () => {
      const { config, intent } = await seedIntent();
      const updated = await completeItem(config, intent.id, row.done);
      assert.equal(updated.id, intent.id);
      assert.deepEqual(updated.consumed_comment, MARKER);
      assert.equal(updated.reassessed_from, 'old-1');
      for (const [key, value] of Object.entries(row.expect)) assert.deepEqual(updated[key], value, key);
      if (row.expect.resolved_at !== null) assert.ok(Date.parse(updated.resolved_at) >= Date.parse(intent.resolved_at));
      assert.deepEqual(await readAll(config), [updated], 'one record, rewritten in place');
    });
  }

  const refusals = [
    ['an unknown id', (c) => completeItem(c, 'nope', { status: 'dispatched' }), 'not_found'],
    ['a status outside the completion set', (c, id) => completeItem(c, id, { status: 'approved' }), 'invalid_status'],
    ['a record that is not executing', async (c, id) => {
      await completeItem(c, id, { status: 'failed' });
      return completeItem(c, id, { status: 'dispatched' });
    }, 'not_executing'],
  ];

  for (const [name, run, code] of refusals) {
    test(`refuses ${name}`, async () => {
      const { config, intent } = await seedIntent();
      await assert.rejects(() => run(config, intent.id), (err) => err instanceof QueueError && err.code === code);
    });
  }

  test('keeps skipped lines byte-for-byte in place', async () => {
    const { config, intent } = await seedIntent();
    const garbage = '{"id":"trunc-1","event":{"repo":"example/re';
    await writeFile(config.pending_queue, `${garbage}\n${(await readFile(config.pending_queue, 'utf8'))}`, 'utf8');
    await completeItem(config, intent.id, { status: 'dispatched', resolved_action: 'respond' });
    const lines = (await readFile(config.pending_queue, 'utf8')).split('\n');
    assert.equal(lines[0], garbage);
    assert.equal(JSON.parse(lines[1]).status, 'dispatched');
  });
});

describe('rewriteFailedItem refusals', () => {
  const rows = [
    ['an unknown id', {}, 'nope', 'not_found'],
    ['a pending item with another queue_reason', { queue_reason: 'low_confidence' }, null, 'already_resolved'],
    ['a failed item a person resolved', { queue_reason: 'assessment_failed', resolve: 'rejected' }, null, 'already_resolved'],
  ];

  for (const [name, seed, id, code] of rows) {
    test(`refuses ${name} and writes nothing`, async () => {
      const config = makeConfig(tmpQueuePath());
      const item = await enqueue(config, {
        event: makeEvent(), assessment: makeAssessment(), queue_reason: seed.queue_reason ?? 'assessment_failed',
      });
      if (seed.resolve) await resolveItem(config, item.id, { action: seed.resolve });
      const before = await readFile(config.pending_queue, 'utf8');
      await assert.rejects(
        () => rewriteFailedItem(config, id ?? item.id, { event: item.event, assessment: item.assessment, queue_reason: 'awaiting_approval' }),
        (err) => err instanceof QueueError && err.code === code,
      );
      assert.equal(await readFile(config.pending_queue, 'utf8'), before);
    });
  }
});

// ---------------------------------------------------------------------------
// getLifecycleState (T7, lr-f0f2) — derives state from live labels, not a
// parallel store.
// ---------------------------------------------------------------------------

describe('getLifecycleState', () => {
  function makeAdapter(labels) {
    return {
      get_item_labels: async () => labels,
    };
  }

  test('returns the bare status/* value (namespace stripped) when present', async () => {
    const adapter = makeAdapter(['status/in-progress', 'kind/bug']);
    const result = await getLifecycleState({}, adapter, { repo: 'owner/repo', number: 1 });

    assert.equal(result.status, 'in-progress');
    assert.deepEqual(result.labels, ['status/in-progress', 'kind/bug']);
  });

  test('returns status: null when no status/* label is present (not an error)', async () => {
    const adapter = makeAdapter(['kind/bug', 'priority/p1']);
    const result = await getLifecycleState({}, adapter, { repo: 'owner/repo', number: 2 });

    assert.equal(result.status, null);
    assert.deepEqual(result.labels, ['kind/bug', 'priority/p1']);
  });

  test('reads live labels via adapter.get_item_labels — never a local store', async () => {
    let called = false;
    const adapter = {
      get_item_labels: async (config, event) => {
        called = true;
        assert.equal(event.repo, 'owner/repo');
        assert.equal(event.number, 7);
        return ['status/awaiting-release'];
      },
    };

    const result = await getLifecycleState({}, adapter, { repo: 'owner/repo', number: 7 });

    assert.ok(called, 'get_item_labels should be called');
    assert.equal(result.status, 'awaiting-release');
  });

  test('honors a config-driven renamed status namespace', async () => {
    const adapter = makeAdapter(['lifecycle/done']);
    const config = { labels: { status_namespace: 'lifecycle' } };

    const result = await getLifecycleState(config, adapter, { repo: 'owner/repo', number: 3 });

    assert.equal(result.status, 'done');
  });
});
