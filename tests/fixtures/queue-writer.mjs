/**
 * Writer process for the cross-process queue lock test in tests/queue.test.js.
 *
 * Usage: node queue-writer.mjs <enqueue|resolve> <queuePath> <count>
 *
 *   enqueue  appends <count> pending items.
 *   resolve  resolves and marks every pending item it sees until it has
 *            handled <count> of them (or gives up after a deadline).
 */

import { enqueue, listItems, resolveItem, markItem } from '../../src/queue.js';

const [mode, queuePath, countArg] = process.argv.slice(2);
const count = Number(countArg);
const config = { pending_queue: queuePath };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runEnqueue() {
  for (let i = 0; i < count; i++) {
    await enqueue(config, {
      event: { id: `evt-${i}`, title: `Event ${i}`, type: 'issue', repo: 'example/repo' },
      assessment: { verdict: 'accept', confidence: 0.9 },
      queue_reason: 'awaiting_approval',
    });
  }
}

async function runResolve() {
  const deadline = Date.now() + 30000;
  let handled = 0;
  while (handled < count) {
    if (Date.now() > deadline) {
      console.error(`resolve writer timed out after handling ${handled} of ${count}`);
      process.exit(2);
    }
    for (const item of await listItems(config)) {
      await resolveItem(config, item.id, { action: 'approved' });
      await markItem(config, item.id, { acknowledged_at: new Date().toISOString() });
      handled++;
    }
    await sleep(5);
  }
}

if (mode === 'enqueue') {
  await runEnqueue();
} else if (mode === 'resolve') {
  await runResolve();
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(64);
}
