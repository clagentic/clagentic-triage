/**
 * Tests driven through the CLI entry point (src/cli.js main):
 *   - approve/override apply the assessment's suggested labels through the
 *     pipeline's _applyLabels path (lr-72bcd5)
 *   - --env-file / CLAGENTIC_TRIAGE_ENV_FILE load a file into the environment
 *     before config loads (lr-29be2c)
 *
 * Label rows run main() in-process with an injected stub adapter; env-file rows
 * spawn the real binary so the process env and exit code are the real ones.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { enqueue, readAll, resolveItem } from '../src/queue.js';
import { startLlmStub, NEEDS_INFO_VERDICT } from './fixtures/llm-stub.js';

const execFileP = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const EVENT = {
  id: 'owner/repo#7', type: 'issue', title: 'Bug', repo: 'owner/repo', number: 7,
  url: 'https://github.com/owner/repo/issues/7',
};

async function setup(configExtra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'triage-cli-test-'));
  const queue = join(dir, 'pending.jsonl');
  const configPath = join(dir, 'config.json');
  const config = {
    pending_queue: queue,
    task_index: join(dir, 'task-index.jsonl'),
    runner: 'openai-compatible',
    runner_url: 'http://127.0.0.1:1/v1',
    model: 'm',
    dispatchers: [{ name: 'noop' }],
    label_auto_approve: ['kind', 'priority'],
    ...configExtra,
  };
  await writeFile(configPath, JSON.stringify(config));
  return { dir, queue, configPath, config };
}

function stubAdapter({ current = [], labelError = null, omit = [] } = {}) {
  const calls = [];
  const adapter = {
    post_comment: async () => { calls.push(['post_comment']); },
    get_item_labels: async () => current,
    unlabel_item: async (_c, _e, label) => { calls.push(['unlabel_item', label]); },
    label_item: async (_c, _e, labels) => {
      if (labelError) throw labelError;
      calls.push(['label_item', labels]);
    },
  };
  for (const name of omit) delete adapter[name];
  return { adapter, calls };
}

async function runMain(argv, adapter, loadError = null) {
  const errs = [];
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  process.stderr.write = (s) => { errs.push(String(s)); return true; };
  process.stdout.write = () => true;
  try {
    await main(['node', 'cli.js', ...argv], {
      loadAdapter: async () => {
        if (loadError) throw loadError;
        return adapter;
      },
    });
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
  }
  return errs.join('');
}

function assessment(labels, classes) {
  return {
    verdict: 'accept',
    confidence: 0.9,
    suggested_action: { classes, body: 'hello', labels },
  };
}

const LABEL_ROWS = [
  {
    name: 'approve applies labels after the action classes with auto_label false (AC1)',
    command: 'approve', classes: ['respond', 'dispatch'],
    labels: ['kind/bug', 'priority/p1'], marked: true,
    expect: [['post_comment'], ['label_item', ['kind/bug', 'priority/p1']], ['label_item', ['status/accepted']]],
  },
  {
    name: 'override to dispatch applies labels (AC2)',
    command: 'override', classes: ['respond'],
    labels: ['kind/bug'], marked: true,
    expect: [['label_item', ['kind/bug']], ['label_item', ['status/accepted']]],
  },
  {
    name: 'single-status invariant: stale status label removed before the new one is applied',
    command: 'approve', classes: ['respond'],
    labels: ['status/accepted', 'kind/bug'], current: ['status/needs-triage'], marked: true,
    expect: [['post_comment'], ['unlabel_item', 'status/needs-triage'], ['label_item', ['status/accepted', 'kind/bug']]],
  },
  {
    name: 'untrusted axis is filtered by the shared trusted-axis gate',
    command: 'approve', classes: ['respond'],
    labels: ['kind/bug', 'area/core'], configExtra: { label_auto_approve: ['kind'] }, marked: true,
    expect: [['post_comment'], ['label_item', ['kind/bug']]],
  },
  {
    name: 'empty labels make no label call (AC3)',
    command: 'approve', classes: ['respond'], labels: [],
    expect: [['post_comment']],
  },
  {
    name: 'adapter without label_item still succeeds (AC3)',
    command: 'approve', classes: ['respond'], labels: ['kind/bug'], omit: ['label_item'],
    expect: [['post_comment']],
  },
  {
    name: 'label_item failure warns, keeps executed actions, and still resolves (AC4)',
    command: 'approve', classes: ['respond'], labels: ['kind/bug'],
    labelError: new Error('boom'),
    expect: [['post_comment']], warn: /owner\/repo#7.*boom/,
  },
  {
    name: 'override: adapter load failure warns and the item still resolves',
    command: 'override', classes: ['respond'], labels: ['kind/bug'],
    loadError: new Error('load boom'),
    expect: [], warn: /owner\/repo#7.*load boom/,
  },
];

describe('CLI approve/override label application', () => {
  for (const row of LABEL_ROWS) {
    it(row.name, async () => {
      const { config, configPath } = await setup(row.configExtra);
      const item = await enqueue(config, {
        event: EVENT, assessment: assessment(row.labels, row.classes), queue_reason: 'low_confidence',
      });
      const { adapter, calls } = stubAdapter(row);
      const argv = row.command === 'override'
        ? ['override', item.id, '--action', 'dispatch', '--config', configPath]
        : ['approve', item.id, '--config', configPath];

      const stderr = await runMain(argv, adapter, row.loadError);

      assert.deepEqual(calls, row.expect);
      if (row.warn) assert.match(stderr, row.warn);
      const [resolved] = await readAll(config);
      assert.notEqual(resolved.status, 'pending');
      assert.equal(typeof resolved.labels_applied_at === 'string', row.marked ?? false, 'labels_applied_at (AC7)');
    });
  }
});

// A dispatch that returns a task id applies status/accepted on both CLI paths,
// whatever auto_label says. Real approve/override commands, noop dispatcher
// (returns an id) or a module that throws (returns none).
const THROWING_DISPATCHER = fileURLToPath(new URL('./fixtures/throwing-dispatcher.js', import.meta.url));

const ACCEPTED_ROWS = [
  {
    name: 'approve with a dispatcher returning an id applies status/accepted (AC2)',
    command: 'approve', classes: ['dispatch'],
    expect: [['label_item', ['status/accepted']]],
  },
  {
    name: 'approve removes a prior status/needs-info (AC2)',
    command: 'approve', classes: ['dispatch'], current: ['status/needs-info'],
    expect: [['unlabel_item', 'status/needs-info'], ['label_item', ['status/accepted']]],
  },
  {
    name: 'override --action dispatch applies status/accepted (AC2)',
    command: 'override', classes: ['respond'],
    expect: [['label_item', ['status/accepted']]],
  },
  {
    name: 'override --action dispatch removes a prior status/needs-info (AC2)',
    command: 'override', classes: ['respond'], current: ['status/needs-info'],
    expect: [['unlabel_item', 'status/needs-info'], ['label_item', ['status/accepted']]],
  },
  ...['approve', 'override'].map((command) => ({
    name: `${command}: every dispatcher erroring applies no status (AC3)`,
    command, classes: command === 'approve' ? ['dispatch'] : ['respond'],
    configExtra: { dispatchers: [{ name: 'boom', module: THROWING_DISPATCHER }] },
    expect: [],
  })),
  ...['approve', 'override'].map((command) => ({
    name: `${command}: no dispatcher configured applies no status (AC3)`,
    command, classes: command === 'approve' ? ['dispatch'] : ['respond'],
    configExtra: { dispatchers: [] },
    expect: [],
  })),
  ...['in-progress', 'in-review', 'awaiting-release', 'released'].map((later) => ({
    name: `approve: an issue carrying status/${later} keeps it (AC4)`,
    command: 'approve', classes: ['dispatch'], current: [`status/${later}`],
    expect: [],
  })),
  {
    name: 'approve: a label failure only warns and the item still resolves (AC5)',
    command: 'approve', classes: ['dispatch'], labelError: new Error('boom'),
    expect: [], warn: /accepted status not applied.*boom/,
  },
  {
    name: 'override: an adapter load failure only warns and the item still resolves (AC5)',
    command: 'override', classes: ['respond'], loadError: new Error('load boom'),
    expect: [], warn: /accepted status not applied.*load boom/,
  },
];

describe('CLI approve/override dispatch applies status/accepted', () => {
  for (const row of ACCEPTED_ROWS) {
    it(row.name, async () => {
      const { config, configPath } = await setup({ auto_label: false, ...row.configExtra });
      const item = await enqueue(config, {
        event: EVENT, assessment: assessment([], row.classes), queue_reason: 'low_confidence',
      });
      const { adapter, calls } = stubAdapter(row);
      const argv = row.command === 'override'
        ? ['override', item.id, '--action', 'dispatch', '--config', configPath]
        : ['approve', item.id, '--config', configPath];

      const origWarn = console.warn;
      const warns = [];
      console.warn = (s) => { warns.push(String(s)); };
      let stderr;
      try {
        stderr = await runMain(argv, adapter, row.loadError);
      } finally {
        console.warn = origWarn;
      }

      assert.deepEqual(calls, row.expect);
      if (row.warn) assert.match(warns.join('\n') + stderr, row.warn);
      const [resolved] = await readAll(config);
      assert.equal(resolved.status, row.command === 'override' ? 'overridden' : 'approved');
      assert.equal(Array.isArray(resolved.dispatch_results), true, 'dispatch_results recorded');
    });
  }
});

// ---------------------------------------------------------------------------
// label / retriage verbs and the approve/override terminal-status check
// (lr-7c8d17, lr-fd56bc, lr-72bcd5). Same main() entry, same stub adapter.
// ---------------------------------------------------------------------------

class ExitSignal extends Error {}

async function seedItem(config, status, { labels = ['kind/bug', 'area/core'], classes = ['respond', 'dispatch'], event = EVENT } = {}) {
  let item = await enqueue(config, {
    event, assessment: assessment(labels, classes), queue_reason: 'awaiting_info',
  });
  if (status !== 'pending') {
    item = await resolveItem(config, item.id, { action: status, resolved_action_class: 'respond' });
  }
  return item;
}

const REPLY = { user: { login: 'reporter', type: 'User' }, body: 'running console v2.3.4' };
const RESOLVED = ['approved', 'rejected', 'overridden', 'superseded'];

const LABEL_VERB_ROWS = ['pending', ...RESOLVED].map((status) => ({
  name: `label applies only the trusted-axis labels and leaves a ${status} item unchanged (AC7)`,
  status, expect: [['label_item', ['kind/bug']]],
}));

describe('CLI label verb', () => {
  for (const row of LABEL_VERB_ROWS) {
    it(row.name, async () => {
      const { config, configPath } = await setup({ label_auto_approve: ['kind'] });
      const item = await seedItem(config, row.status);
      const before = await readAll(config);
      const { adapter, calls } = stubAdapter();

      const stderr = await runMain(['label', item.id, '--config', configPath], adapter);

      assert.equal(stderr, '');
      assert.deepEqual(calls, row.expect, 'no post_comment, dispatch or other action');
      // Only the bookkeeping marker may differ; status, resolution and assessment are unchanged.
      const [after] = await readAll(config);
      assert.equal(typeof after.labels_applied_at, 'string', 'labels_applied_at recorded (AC7)');
      const { labels_applied_at: _marker, ...rest } = after;
      assert.deepEqual(rest, before[0]);
    });
  }
});

describe('CLI approve/override on a resolved item', () => {
  for (const status of RESOLVED) {
    for (const command of ['approve', 'override']) {
      it(`${command} on a ${status} item exits non-zero naming the status before any adapter call (AC8)`, async () => {
        const { config, configPath } = await setup();
        const item = await seedItem(config, status);
        const before = await readAll(config);
        const { adapter, calls } = stubAdapter();
        let loaded = false;
        const argv = command === 'override'
          ? ['override', item.id, '--action', 'dispatch', '--config', configPath]
          : ['approve', item.id, '--config', configPath];

        const origExit = process.exit;
        let code = null;
        process.exit = (c) => { code = c; throw new ExitSignal(`exit ${c}`); };
        const errs = [];
        const origErr = process.stderr.write;
        process.stderr.write = (s) => { errs.push(String(s)); return true; };
        try {
          await main(['node', 'cli.js', ...argv], { loadAdapter: async () => { loaded = true; return adapter; } });
        } catch (e) {
          if (!(e instanceof ExitSignal)) throw e;
        } finally {
          process.exit = origExit;
          process.stderr.write = origErr;
        }

        assert.equal(code, 1);
        assert.match(errs.join(''), new RegExp(`status: ${status}`));
        assert.equal(loaded, false, 'the adapter must not be loaded');
        assert.deepEqual(calls, []);
        assert.deepEqual(await readAll(config), before);
      });
    }
  }
});

describe('CLI retriage verb', () => {
  const ROWS = [
    { name: 'a pending item is re-assessed with the thread folded in and superseded (AC6)', status: 'pending', old: 'superseded' },
    { name: 'a terminal item is re-assessed with the thread folded in, left unchanged and linked (AC6)', status: 'approved', old: 'approved' },
    {
      name: 'an item queued with comment_count 0 still gets a reply posted since (AC6)',
      status: 'pending', old: 'superseded', event: { ...EVENT, comment_count: 0 },
    },
  ];
  for (const row of ROWS) {
    it(row.name, async () => {
      const stub = await startLlmStub(NEEDS_INFO_VERDICT);
      const savedToken = process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN;
      delete process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN;
      try {
        const { config, configPath } = await setup({ runner_url: stub.url });
        const item = await seedItem(config, row.status, row.event ? { event: row.event } : {});
        const before = await readAll(config);
        const { adapter, calls } = stubAdapter();
        adapter.list_comments = async () => { calls.push(['list_comments']); return [REPLY]; };

        const stderr = await runMain(['retriage', item.id, '--config', configPath], adapter);

        assert.doesNotMatch(stderr, /error|failed/i);
        assert.match(stub.prompts.join('\n'), /@reporter[\s\S]*v2\.3\.4/);
        assert.equal(calls.filter(([name]) => name === 'list_comments').length, 1);
        assert.equal(calls.some(([name]) => name === 'post_comment'), false, 'retriage runs no action class');

        const after = await readAll(config);
        const old = after.find((i) => i.id === item.id);
        assert.equal(old.status, row.old);
        if (row.old === 'approved') assert.deepEqual(old, before[0]);
        const fresh = after.filter((i) => i.id !== item.id);
        assert.equal(fresh.length, 1);
        assert.equal(fresh[0].status, 'pending');
        assert.equal(fresh[0].reassessed_from, item.id);
      } finally {
        if (savedToken !== undefined) process.env.CLAGENTIC_TRIAGE_GITHUB_TOKEN = savedToken;
        await stub.close();
      }
    });
  }
});

// A failed model call through the CLI: retriage records nothing, review says no
// assessment was made.
describe('CLI on a failed model call', () => {
  it('retriage exits 1 with the cause and leaves the queue file unchanged (AC7)', async () => {
    const { config, configPath, queue } = await setup();
    const item = await seedItem(config, 'pending');
    const before = await readFile(queue, 'utf8');
    const { adapter, calls } = stubAdapter();
    const origExit = process.exit;
    let code = null;
    process.exit = (c) => { code = c; throw new ExitSignal(`exit ${c}`); };
    const errs = [];
    const origErr = process.stderr.write;
    process.stderr.write = (s) => { errs.push(String(s)); return true; };
    try {
      await main(['node', 'cli.js', 'retriage', item.id, '--config', configPath], { loadAdapter: async () => adapter });
    } catch (e) {
      if (!(e instanceof ExitSignal)) throw e;
    } finally {
      process.exit = origExit;
      process.stderr.write = origErr;
    }

    assert.equal(code, 1);
    assert.match(errs.join(''), /no assessment was made .*exit_nonzero: openai-compatible fetch failed/);
    assert.deepEqual(calls, []);
    assert.equal(await readFile(queue, 'utf8'), before);
  });

  it('review tells failed entries from verdicts and prints an old one as before (AC9)', async () => {
    const { config, configPath } = await setup();
    const failed = { ...assessment([], ['escalate']), verdict: 'escalate', confidence: 0, assessment_failed: { code: 'timeout', message: 'LLM call timed out' } };
    const next_at = '2026-06-01T00:05:00.000Z';
    await enqueue(config, { event: EVENT, assessment: failed, queue_reason: 'assessment_failed', retry: { attempts: 1, next_at } });
    await enqueue(config, { event: EVENT, assessment: failed, queue_reason: 'assessment_failed', retry: { attempts: 12, next_at: null } });
    await enqueue(config, { event: EVENT, assessment: assessment([], ['escalate']), queue_reason: 'low_confidence' });

    const lines = [];
    const origOut = process.stdout.write;
    process.stdout.write = (s) => { lines.push(String(s)); return true; };
    try {
      await main(['node', 'cli.js', 'review', '--config', configPath]);
    } finally {
      process.stdout.write = origOut;
    }

    const [, retried, limit, old] = lines;
    assert.match(retried, /no assessment was made: timeout: LLM call timed out\n {2}attempts=1 next_try=2026-06-01T00:05:00\.000Z /);
    assert.match(limit, /no assessment was made: .*\n {2}attempts=12 limit reached/);
    assert.doesNotMatch(retried + limit, /verdict=|confidence=/);
    assert.match(old, /\n {2}verdict=accept confidence=0\.90 reason=low_confidence status=pending\n$/);
  });
});

const ENV_VAR_BAD = 'CLAGENTIC_TRIAGE_CONFIDENCE_THRESHOLD';

async function runBinary(args, env) {
  const home = await mkdtemp(join(tmpdir(), 'triage-cli-home-'));
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [CLI_PATH, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

// The env file sets an invalid threshold: the config loader rejecting it proves
// the loader saw the file's variable. `file: null` means the path does not exist.
// node >= 22 itself scans argv for --env-file and exits 9 with its own message
// before src/cli.js runs, so the flag form with a missing file asserts only a
// non-zero exit (code: 'nonzero'); the variable form is always the CLI's (exit 1).
const ENV_ROWS = [
  {
    name: 'flag: config loader sees a variable only the file provides (AC5)',
    cmd: 'review', via: 'flag', file: `# comment\n${ENV_VAR_BAD}=not-a-number\n`,
    code: 1, stderr: new RegExp(`${ENV_VAR_BAD} must be a number`),
  },
  {
    name: 'CLAGENTIC_TRIAGE_ENV_FILE selects the file when no flag is given (AC5)',
    cmd: 'review', via: 'var', file: `export ${ENV_VAR_BAD}="not-a-number"\n`,
    code: 1, stderr: new RegExp(`${ENV_VAR_BAD} must be a number`),
  },
  {
    name: 'a variable already set in the process env is not overwritten (AC5)',
    cmd: 'review', via: 'flag', file: `${ENV_VAR_BAD}=not-a-number\n`,
    env: { [ENV_VAR_BAD]: '0.5' }, code: 0,
  },
  {
    name: 'missing file via flag exits non-zero naming the path (AC6)',
    cmd: 'review', via: 'flag', file: null, code: 'nonzero', namesPath: true,
  },
  {
    name: 'missing file via flag on help exits non-zero naming the path (AC6)',
    cmd: 'help', via: 'flag', file: null, code: 'nonzero', namesPath: true,
  },
  {
    name: 'missing file via variable exits 1 naming the path (AC6)',
    cmd: 'review', via: 'var', file: null, code: 1, namesPath: true,
  },
  {
    name: 'missing file via variable on help exits 1 naming the path (AC6)',
    cmd: 'help', via: 'var', file: null, code: 1, namesPath: true,
  },
  {
    name: 'no env file is read when neither flag nor variable is set',
    cmd: 'review', via: 'none', file: null, code: 0,
  },
];

describe('CLI --env-file / CLAGENTIC_TRIAGE_ENV_FILE', () => {
  for (const row of ENV_ROWS) {
    it(row.name, async () => {
      const { dir, configPath } = await setup();
      const envFile = join(dir, 'triage.env');
      if (row.file !== null) await writeFile(envFile, row.file);

      const args = [row.cmd, '--config', configPath];
      const env = { ...row.env };
      if (row.via === 'flag') args.push('--env-file', envFile);
      if (row.via === 'var') env.CLAGENTIC_TRIAGE_ENV_FILE = envFile;

      const r = await runBinary(args, env);

      if (row.code === 'nonzero') assert.notEqual(r.code, 0, r.stderr);
      else assert.equal(r.code, row.code, r.stderr);
      if (row.stderr) assert.match(r.stderr, row.stderr);
      if (row.namesPath) assert.ok(r.stderr.includes(envFile), r.stderr);
    });
  }
});
