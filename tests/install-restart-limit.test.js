/**
 * Regression coverage: a persistently-failing clagentic-triage.service
 * (e.g. status=217/USER because RUN_USER was removed from the host after
 * install) must not restart forever. This suite renders the REAL
 * deploy/clagentic-triage.service.template via the real deploy/install.sh and
 * asserts the StartLimitIntervalSec/StartLimitBurst bound in [Unit], and the
 * systemctl calls around the restart.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, cpSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

import { sandboxEnv } from './fixtures/install-bin-dir.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const INSTALL_SH = join(REPO_ROOT, 'deploy', 'install.sh');
const REAL_SERVICE_TEMPLATE = join(REPO_ROOT, 'deploy', 'clagentic-triage.service.template');
const REAL_RUN_TEMPLATE = join(REPO_ROOT, 'deploy', 'clagentic-triage-run.template');

function makeFakeSystem(dir) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });

  const write = (name, script) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/usr/bin/env bash\n${script}\n`);
    chmodSync(p, 0o755);
  };

  // Run identity always pre-exists in these tests — this suite is about
  // the rendered unit's restart-bounding shape, not user provisioning
  // (lr-7de17d covers that end to end).
  write('id', `[ "$1" = "-u" ] && { echo 64999; exit 0; }; exit 1`);
  write('getent', `exit 0`);
  write('useradd', `exit 0`);
  write('groupadd', `exit 0`);
  write('chown', `exit 0`);
  // Logs every invocation (verb + full argv) to systemctl-calls.log so
  // tests can assert install.sh's call sequence, e.g. that reset-failed
  // runs before enable/restart. is-active always succeeds so the post-
  // restart poll loop in install.sh doesn't block on a real service.
  // `show -p LoadState --value` defaults to "not-found" (the real
  // systemctl's own value for a unit it has never heard of), matching a
  // fresh host; individual tests override this stub when they need to
  // simulate a loaded unit (active or failed).
  write('systemctl', `
echo "$*" >> "${join(dir, 'systemctl-calls.log')}"
case "$1" in
  is-active) exit 0 ;;
  show) echo "not-found" ;;
  *) exit 0 ;;
esac
`);
  write('git', `
sub="$1"; shift
case "$sub" in
  clone)
    dest="\${@: -1}"
    mkdir -p "$dest/.git"
    mkdir -p "$dest/deploy"
    exit 0
    ;;
  -C)
    repo="$1"; shift
    action="$1"
    case "$action" in
      fetch) exit 0 ;;
      checkout) exit 0 ;;
      reset) exit 0 ;;
      rev-parse) echo "deadbeefcafef00d0000000000000000000000" ;;
    esac
    exit 0
    ;;
esac
exit 0
`);
  write('npm', `exit 0`);
  write('flock', `exit 0`);

  return { binDir };
}

function seedCodeDir(codeDir) {
  mkdirSync(join(codeDir, '.git'), { recursive: true });
  mkdirSync(join(codeDir, 'deploy'), { recursive: true });
  // Real templates, not stand-ins — the point of this suite is to catch
  // regressions in the actual shipped unit shape.
  cpSync(REAL_RUN_TEMPLATE, join(codeDir, 'deploy', 'clagentic-triage-run.template'));
  cpSync(REAL_SERVICE_TEMPLATE, join(codeDir, 'deploy', 'clagentic-triage.service.template'));
}

// Extracts a named systemd section's body by splitting the file on section
// headers (`^[Name]`) rather than a regex lookahead to the next header or
// end-of-string. A lookahead-based `(?=^\[\w+\]|$)` approach only bounds the
// match correctly when another section follows; when the target section is
// the LAST one in the file, "end of string" has to be expressed some other
// way than `\Z`, since JS regex treats `\Z` as a literal 'Z' character, not
// an end-of-input anchor (that's Perl/Python/.NET syntax). Splitting on
// headers sidesteps the anchor question entirely and works identically
// whether the target section is first, middle, or last.
function extractUnitSectionByHeaderSplit(fileContents, sectionName) {
  const parts = fileContents.split(/^\[(\w+)\]$/m);
  // parts alternates: [preamble, header1, body1, header2, body2, ...]
  for (let i = 1; i < parts.length; i += 2) {
    if (parts[i] === sectionName) {
      return parts[i + 1];
    }
  }
  return null;
}

function runInstall(env, extraPath) {
  const fullEnv = {
    ...process.env,
    ...env,
    PATH: `${extraPath}:${process.env.PATH}`,
  };
  return spawnSync('bash', [INSTALL_SH], { env: fullEnv, encoding: 'utf8' });
}

describe('extractUnitSectionByHeaderSplit — [Unit]-section extraction helper', () => {
  it('extracts the [Unit] body when another section follows it', () => {
    const contents = '[Unit]\nStartLimitBurst=6\n\n[Service]\nType=simple\n';
    const section = extractUnitSectionByHeaderSplit(contents, 'Unit');
    assert.ok(section !== null);
    assert.match(section, /^StartLimitBurst=6$/m);
    assert.ok(!section.includes('Type=simple'), '[Unit] body must not bleed into [Service]');
  });

  it('extracts the [Unit] body when [Unit] is the LAST section in the file', () => {
    // The regression case: a lookahead of `(?=^\[\w+\]|\Z)` relies on \Z as
    // an end-of-string anchor, which JS regex does not support (\Z matches
    // a literal 'Z'), so that approach silently fails to bound the match
    // when there is no following section header to anchor on.
    const contents = '[Service]\nType=simple\n\n[Unit]\nStartLimitBurst=6\nStartLimitIntervalSec=300\n';
    const section = extractUnitSectionByHeaderSplit(contents, 'Unit');
    assert.ok(section !== null, 'expected a [Unit] section even when it is last in the file');
    assert.match(section, /^StartLimitBurst=6$/m);
    assert.match(section, /^StartLimitIntervalSec=300$/m);
  });

  it('returns null when the named section is absent', () => {
    const contents = '[Service]\nType=simple\n';
    assert.equal(extractUnitSectionByHeaderSplit(contents, 'Unit'), null);
  });
});

describe('deploy/install.sh — bounded restart + identity guard on the rendered unit', () => {
  let workDir;

  before(() => {
    workDir = mkdtempSync(join(tmpdir(), 'clagentic-install-restart-limit-test-'));
  });

  after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('renders a [Unit] StartLimitIntervalSec/StartLimitBurst bound so a persistent failure exhausts its restart budget', () => {
    const caseDir = join(workDir, 'start-limit');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);

    const unitPath = join(unitDir, 'clagentic-triage.service');
    assert.ok(existsSync(unitPath), 'unit should have been rendered');
    const unitContents = readFileSync(unitPath, 'utf8');

    // Bound must be a finite window and a finite count — not commented out,
    // not left as a placeholder. Burst=0 would disable the limit entirely
    // (systemd treats a zero burst as "no limit"), reopening the infinite
    // restart loop this suite exists to catch, so assert it's strictly
    // positive rather than just numeric.
    assert.match(unitContents, /^StartLimitIntervalSec=\d+$/m);
    const burstLineMatch = unitContents.match(/^StartLimitBurst=(\d+)$/m);
    assert.ok(burstLineMatch, 'expected a StartLimitBurst= line in the rendered unit');
    assert.ok(
      Number(burstLineMatch[1]) > 0,
      `StartLimitBurst must be > 0 (got ${burstLineMatch[1]}) — a zero burst disables the start limit entirely`,
    );

    // Directives belong in [Unit], not [Service] — systemd ignores
    // StartLimit* silently if placed in the wrong section. Extract the
    // [Unit] section strictly (between the [Unit] header and the next
    // section header) rather than "everything before [Service]", so this
    // still catches a future reorder that puts [Service] ahead of [Unit].
    //
    // Split on section headers rather than a lookahead-to-end-of-string
    // regex: JS regex has no \Z (Perl/Python end-of-input anchor) — it
    // matches a literal capital Z character, not "end of string" — so a
    // `(?=^\[\w+\]|\Z)` lookahead only terminates the match at the next
    // section header and silently fails to bound it when [Unit] is the
    // LAST section in the file (covered below by
    // extractUnitSectionByHeaderSplit's own dedicated test case).
    const unitSection = extractUnitSectionByHeaderSplit(unitContents, 'Unit');
    assert.ok(unitSection !== null, 'expected a [Unit] section in the rendered unit');
    assert.match(unitSection, /^StartLimitIntervalSec=\d+$/m, 'StartLimitIntervalSec must be in [Unit]');
    assert.match(unitSection, /^StartLimitBurst=\d+$/m, 'StartLimitBurst must be in [Unit]');

    // RestartSec must stay strictly under the interval, or the burst count
    // would never be reachable within the window at all — an exact `==`
    // fit is only reachable if the Nth restart lands at precisely the
    // window boundary, which systemd's own counting does not guarantee
    // (the window resets relative to the first counted start, not a fixed
    // clock edge), so require real headroom rather than allowing an exact
    // equality that could pass by chance and still race the limit.
    const restartSecMatch = unitContents.match(/^RestartSec=(\d+)$/m);
    const intervalMatch = unitContents.match(/^StartLimitIntervalSec=(\d+)$/m);
    const burstMatch = unitContents.match(/^StartLimitBurst=(\d+)$/m);
    assert.ok(restartSecMatch && intervalMatch && burstMatch);
    const restartSec = Number(restartSecMatch[1]);
    const interval = Number(intervalMatch[1]);
    const burst = Number(burstMatch[1]);
    assert.ok(
      restartSec * burst < interval,
      `restart budget (RestartSec=${restartSec} * StartLimitBurst=${burst} = ${restartSec * burst}) must fit strictly within StartLimitIntervalSec=${interval}, or the burst limit can never reliably trip`,
    );
  });

  // Builds a systemctl stub reporting the given LoadState (e.g.
  // "not-found", "loaded") for `show -p LoadState --value`, optionally
  // fails reset-failed with a distinctive stderr message, and drives
  // `is-active`'s exit code from `isActive` (default true) so a
  // failed/inactive-unit case actually differs from an active one from
  // install.sh's perspective — the original stub hardcoded `is-active`
  // to always exit 0 regardless of the simulated LoadState, so the
  // "failed" and "active" test cases below were, from install.sh's point
  // of view, identical (is-active always looked active either way). Every
  // call is logged to systemctl-calls.log so tests can assert install.sh's
  // call sequence.
  function writeLoadStateSystemctlStub(binDir, caseDir, loadState, resetFailedFails, isActive = true) {
    const resetFailedCase = resetFailedFails
      ? '  reset-failed) echo "Failed to reset failed state: unit-test-simulated-dbus-error" >&2; exit 1 ;;\n'
      : '';
    const isActiveExit = isActive ? 0 : 3;
    writeFileSync(
      join(binDir, 'systemctl'),
      `#!/usr/bin/env bash\n`
        + `echo "$*" >> "${join(caseDir, 'systemctl-calls.log')}"\n`
        + `case "$1" in\n`
        + `  is-active) exit ${isActiveExit} ;;\n`
        + `  show) echo "${loadState}" ;;\n`
        + resetFailedCase
        + `  *) exit 0 ;;\n`
        + `esac\n`,
    );
    chmodSync(join(binDir, 'systemctl'), 0o755);
  }

  it('skips systemctl reset-failed on a fresh host where the unit is not loaded', () => {
    // daemon-reload does NOT eagerly load a unit, so a fresh host's unit
    // has LoadState=not-found. `systemctl reset-failed` on a not-loaded
    // unit errors against real systemctl, so install.sh must gate the call
    // on LoadState and skip it entirely here rather than running it
    // unconditionally (which would abort a fresh install under `set -e`).
    // The shared systemctl stub's `show -p LoadState` defaults to
    // "not-found", matching this case.
    const caseDir = join(workDir, 'reset-failed-skip-fresh-host');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);

    const callsLogPath = join(caseDir, 'systemctl-calls.log');
    assert.ok(existsSync(callsLogPath), 'expected the systemctl stub to have logged calls');
    const calls = readFileSync(callsLogPath, 'utf8').trim().split('\n');

    const showIdx = calls.findIndex((c) => c.startsWith('show'));
    const resetFailedIdx = calls.findIndex((c) => c.startsWith('reset-failed'));
    const enableIdx = calls.findIndex((c) => c.startsWith('enable'));
    const restartIdx = calls.findIndex((c) => c.startsWith('restart'));

    assert.ok(showIdx >= 0, `expected install.sh to check 'systemctl show -p LoadState', got calls: ${calls.join(' | ')}`);
    assert.equal(resetFailedIdx, -1, `reset-failed must not run when the unit is not loaded, got calls: ${calls.join(' | ')}`);
    assert.ok(enableIdx >= 0, `expected a 'systemctl enable' call, got calls: ${calls.join(' | ')}`);
    assert.ok(restartIdx >= 0, `expected a 'systemctl restart' call, got calls: ${calls.join(' | ')}`);
  });

  it('clears a tripped start-limit via systemctl reset-failed before enable/restart when the unit is loaded and failed', () => {
    // Once StartLimitBurst (asserted above) trips on a persistent failure,
    // the unit lands in `failed` (LoadState stays "loaded") and the trip is
    // sticky: a later `systemctl restart`, even after the host is
    // repaired, is refused with "start request repeated too quickly" until
    // something clears it. install.sh must run `systemctl reset-failed`
    // itself so a post-merge install recovers a previously-tripped unit
    // without a manual operator step.
    const caseDir = join(workDir, 'reset-failed');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    writeLoadStateSystemctlStub(binDir, caseDir, 'loaded', false);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);

    const callsLogPath = join(caseDir, 'systemctl-calls.log');
    assert.ok(existsSync(callsLogPath), 'expected the systemctl stub to have logged calls');
    const calls = readFileSync(callsLogPath, 'utf8').trim().split('\n');

    const resetFailedIdx = calls.findIndex((c) => c.startsWith('reset-failed'));
    const enableIdx = calls.findIndex((c) => c.startsWith('enable'));
    const restartIdx = calls.findIndex((c) => c.startsWith('restart'));

    assert.ok(resetFailedIdx >= 0, `expected a 'systemctl reset-failed' call, got calls: ${calls.join(' | ')}`);
    assert.ok(enableIdx >= 0, `expected a 'systemctl enable' call, got calls: ${calls.join(' | ')}`);
    assert.ok(restartIdx >= 0, `expected a 'systemctl restart' call, got calls: ${calls.join(' | ')}`);
    assert.ok(
      resetFailedIdx < enableIdx && resetFailedIdx < restartIdx,
      `reset-failed must run before enable/restart, got order: ${calls.join(' | ')}`,
    );
  });

  it('clears the start-rate counter via systemctl reset-failed when the unit is loaded and still active', () => {
    // Gating on `systemctl is-failed` alone misses this case: systemd's
    // start-rate counter (what StartLimitBurst tracks) is attached to a
    // unit for as long as it stays LOADED, not only once it has landed in
    // `failed`. A unit that is loaded and currently active/auto-restarting
    // when this install runs can still be carrying counted starts from a
    // recent restart burst, and this install's own restart could push it
    // over StartLimitBurst with nothing here to clear it first. Gating on
    // LoadState=loaded (regardless of ActiveState) covers this window;
    // gating on is-failed alone would not.
    const caseDir = join(workDir, 'reset-failed-loaded-active');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    writeLoadStateSystemctlStub(binDir, caseDir, 'loaded', false);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);

    const callsLogPath = join(caseDir, 'systemctl-calls.log');
    const calls = readFileSync(callsLogPath, 'utf8').trim().split('\n');
    const resetFailedIdx = calls.findIndex((c) => c.startsWith('reset-failed'));
    const enableIdx = calls.findIndex((c) => c.startsWith('enable'));
    const restartIdx = calls.findIndex((c) => c.startsWith('restart'));

    assert.ok(resetFailedIdx >= 0, `expected a 'systemctl reset-failed' call for a loaded-but-active unit, got calls: ${calls.join(' | ')}`);
    assert.ok(
      resetFailedIdx < enableIdx && resetFailedIdx < restartIdx,
      `reset-failed must run before enable/restart, got order: ${calls.join(' | ')}`,
    );
  });

  it('fails loudly when systemctl reset-failed fails on a unit that IS loaded', () => {
    // When the unit is loaded, reset-failed always has a real target — a
    // non-zero exit here means something genuinely wrong (e.g. systemd/
    // dbus unreachable), not "nothing to reset". install.sh runs under
    // `set -e` with no `|| true` on this call, so a failing reset-failed
    // must abort the install with its stderr visible rather than being
    // swallowed.
    const caseDir = join(workDir, 'reset-failed-fails-loud');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    writeLoadStateSystemctlStub(binDir, caseDir, 'loaded', true);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.notEqual(result.status, 0, 'install.sh must fail when reset-failed fails');
    assert.match(result.stderr, /unit-test-simulated-dbus-error/, 'the real stderr must surface, not be swallowed');

    const callsLogPath = join(caseDir, 'systemctl-calls.log');
    const calls = readFileSync(callsLogPath, 'utf8').trim().split('\n');
    const enableIdx = calls.findIndex((c) => c.startsWith('enable'));
    const restartIdx = calls.findIndex((c) => c.startsWith('restart'));
    assert.equal(enableIdx, -1, 'enable must not run after a failing reset-failed aborts the install');
    assert.equal(restartIdx, -1, 'restart must not run after a failing reset-failed aborts the install');
  });

  it('reports active after restart when systemctl is-active reports the unit up', () => {
    // Companion to the "stays inactive" case below — asserts the two cases
    // actually differ from install.sh's own point of view. The original
    // shared systemctl stub hardcoded `is-active` to always exit 0
    // regardless of the simulated LoadState/ActiveState, so a "failed unit"
    // test case and an "active unit" test case were indistinguishable to
    // install.sh's post-restart poll loop — both looked active. This pair
    // drives `is-active`'s exit code explicitly via writeLoadStateSystemctlStub's
    // `isActive` param instead of relying on the always-succeeds default.
    const caseDir = join(workDir, 'post-restart-poll-active');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    writeLoadStateSystemctlStub(binDir, caseDir, 'loaded', false, true);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /active after \d+s/, `expected install.sh to report active, got stdout: ${result.stdout}`);
    assert.doesNotMatch(result.stdout, /did not report active/, 'must not warn when is-active reports up');
  });

  it('warns rather than reports active when systemctl is-active never reports the unit up', () => {
    // The other half of the pair above: when `is-active` genuinely stays
    // non-zero, install.sh's poll loop must fall through to its WARNING
    // path, not silently claim success. There is no override for the poll
    // loop's fixed 30s/2s timing, so this test genuinely waits out the
    // full 30s; kept as the suite's only test doing so.
    const caseDir = join(workDir, 'post-restart-poll-inactive');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    writeLoadStateSystemctlStub(binDir, caseDir, 'loaded', false, false);

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      binDir,
    );

    // install.sh itself still exits 0 here (the WARNING path logs and
    // continues rather than aborting the install) — the assertion that
    // matters is which message it printed.
    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);
    assert.match(
      result.stdout,
      /WARNING: .* did not report active within 30s/,
      `expected install.sh's inactive-after-restart WARNING, got stdout: ${result.stdout}`,
    );
    assert.doesNotMatch(result.stdout, /active after \d+s/, 'must not claim active when is-active never reported up');
  });

  it('_sed_escape_replacement: a substituted value containing #, & and a backslash renders verbatim', () => {
    // sed's replacement text treats '&' (whole match), backslash (escape
    // introducer), and '#' (this script's chosen delimiter) as special.
    // ENV_FILE is substituted into the rendered unit's
    // `EnvironmentFile=-@@ENV_FILE@@` line and, unlike INSTALL_DIR, is never
    // touched as a real filesystem path by install.sh itself (no mkdir/cd
    // against it) — safe to set to a value containing characters that are
    // not necessarily valid in a real directory install.sh needs to create.
    const caseDir = join(workDir, 'sed-escape-replacement');
    const unitDir = join(caseDir, 'systemd');
    mkdirSync(join(caseDir, 'opt'), { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    seedCodeDir(join(caseDir, 'code'));

    const { binDir } = makeFakeSystem(caseDir);
    const trickyEnvFile = '/etc/clagentic-triage/tri#age&env\\file.env';

    const result = runInstall(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_RUN_USER: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'clagentic-triage-test',
        CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        CLAGENTIC_TRIAGE_ENV_FILE: trickyEnvFile,
        TMPDIR: caseDir,
      },
      binDir,
    );

    assert.equal(result.status, 0, `install.sh failed: ${result.stderr}\n${result.stdout}`);

    const unitPath = join(unitDir, 'clagentic-triage.service');
    const unitContents = readFileSync(unitPath, 'utf8');
    assert.ok(
      unitContents.includes(`EnvironmentFile=-${trickyEnvFile}`),
      `expected the ENV_FILE value containing #, & and \\ to render verbatim, got unit contents: ${unitContents}`,
    );
    assert.ok(!unitContents.includes('@@ENV_FILE@@'), 'placeholder token must not survive rendering');
  });
});
