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
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { enqueue, readAll } from '../src/queue.js';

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

async function runMain(argv, adapter) {
  const errs = [];
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  process.stderr.write = (s) => { errs.push(String(s)); return true; };
  process.stdout.write = () => true;
  try {
    await main(['node', 'cli.js', ...argv], { loadAdapter: async () => adapter });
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
    labels: ['kind/bug', 'priority/p1'],
    expect: [['post_comment'], ['label_item', ['kind/bug', 'priority/p1']]],
  },
  {
    name: 'override to dispatch applies labels (AC2)',
    command: 'override', classes: ['respond'],
    labels: ['kind/bug'],
    expect: [['label_item', ['kind/bug']]],
  },
  {
    name: 'single-status invariant: stale status label removed before the new one is applied',
    command: 'approve', classes: ['respond'],
    labels: ['status/accepted', 'kind/bug'], current: ['status/needs-triage'],
    expect: [['post_comment'], ['unlabel_item', 'status/needs-triage'], ['label_item', ['status/accepted', 'kind/bug']]],
  },
  {
    name: 'untrusted axis is filtered by the shared trusted-axis gate',
    command: 'approve', classes: ['respond'],
    labels: ['kind/bug', 'area/core'], configExtra: { label_auto_approve: ['kind'] },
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

      const stderr = await runMain(argv, adapter);

      assert.deepEqual(calls, row.expect);
      if (row.warn) assert.match(stderr, row.warn);
      const [resolved] = await readAll(config);
      assert.notEqual(resolved.status, 'pending');
    });
  }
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

describe('CLI --env-file / CLAGENTIC_TRIAGE_ENV_FILE', () => {
  // The env file sets an invalid threshold: the loader rejecting it proves the
  // loader saw the file's variable.
  it('flag: config loader sees a variable only the file provides (AC5)', async () => {
    const { dir, configPath } = await setup();
    const envFile = join(dir, 'triage.env');
    await writeFile(envFile, `# comment\n${ENV_VAR_BAD}=not-a-number\n`);
    const r = await runBinary(['review', '--config', configPath, '--env-file', envFile], {});
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`${ENV_VAR_BAD} must be a number`));
  });

  it('CLAGENTIC_TRIAGE_ENV_FILE selects the file when no flag is given (AC5)', async () => {
    const { dir, configPath } = await setup();
    const envFile = join(dir, 'triage.env');
    await writeFile(envFile, `export ${ENV_VAR_BAD}="not-a-number"\n`);
    const r = await runBinary(['review', '--config', configPath], { CLAGENTIC_TRIAGE_ENV_FILE: envFile });
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`${ENV_VAR_BAD} must be a number`));
  });

  it('a variable already set in the process env is not overwritten (AC5)', async () => {
    const { dir, configPath } = await setup();
    const envFile = join(dir, 'triage.env');
    await writeFile(envFile, `${ENV_VAR_BAD}=not-a-number\n`);
    const r = await runBinary(
      ['review', '--config', configPath, '--env-file', envFile],
      { [ENV_VAR_BAD]: '0.5' },
    );
    assert.equal(r.code, 0, r.stderr);
  });

  // node >= 22 itself scans argv for --env-file and exits 9 with its own
  // message before src/cli.js runs, so the exit code is only asserted non-zero
  // for the flag form; the variable form is always handled by the CLI (exit 1).
  it('a missing file exits non-zero naming the path (AC6)', async () => {
    const { dir, configPath } = await setup();
    const missing = join(dir, 'absent.env');
    for (const cmd of ['review', 'help']) {
      const r = await runBinary([cmd, '--config', configPath, '--env-file', missing], {});
      assert.notEqual(r.code, 0, cmd);
      assert.ok(r.stderr.includes(missing), `${cmd}: ${r.stderr}`);

      const v = await runBinary([cmd, '--config', configPath], { CLAGENTIC_TRIAGE_ENV_FILE: missing });
      assert.equal(v.code, 1, cmd);
      assert.ok(v.stderr.includes(missing), `${cmd}: ${v.stderr}`);
    }
  });

  it('no env file is read when neither flag nor variable is set', async () => {
    const { configPath } = await setup();
    const r = await runBinary(['review', '--config', configPath], {});
    assert.equal(r.code, 0, r.stderr);
  });
});
