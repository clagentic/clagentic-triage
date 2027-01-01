/**
 * Regression coverage: deploy/install.sh must complete
 * end-to-end (git-sync AND npm ci) when invoked with HOME unset entirely —
 * the shape of a headless automation context (no PAM session, no interactive
 * login, no inherited HOME), where anything resolving `~` aborts.
 *
 * This suite reproduces the automation context directly rather than
 * stubbing it away:
 *   - HOME is deleted from the child environment outright (not set to "" —
 *     unset, matching the live failure exactly).
 *   - git-sync makes a first clone into the code folder.
 *   - npm ci runs for real (no stub) against this repo's own
 *     package.json/package-lock.json, which declare zero dependencies —
 *     genuinely exercises `npm ci --omit=dev` end to end without requiring
 *     network access to fetch anything.
 *
 * Requires running as root (uid 0) to give the data folder to another
 * account. Skips itself when not root or when the `nobody` account is
 * unavailable.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync, execSync } from 'node:child_process';

import { sandboxEnv } from './fixtures/install-bin-dir.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const INSTALL_SH = join(REPO_ROOT, 'deploy', 'install.sh');

const IS_ROOT = process.getuid ? process.getuid() === 0 : false;
const CAN_RUN = IS_ROOT && spawnSync('id', ['-u', 'nobody']).status === 0;

/**
 * Stub only the non-git, non-npm external commands install.sh shells out
 * to (systemctl, useradd family) — leaving the real `git`, `npm`, and
 * `chown` on PATH so the HOME-unset behaviour under test is genuine.
 */
function makeFakeSystemCommands(dir) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const write = (name, script) => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/usr/bin/env bash\n${script}\n`);
    chmodSync(p, 0o755);
  };
  write('getent', 'exit 0');
  write('useradd', 'exit 0');
  write('groupadd', 'exit 0');
  write('systemctl', 'case "$1" in is-active) exit 0 ;; *) exit 0 ;; esac');
  return binDir;
}

function runInstallWithoutHome(env, extraPath) {
  // Build the child env from scratch (env -i style) rather than spreading
  // process.env and deleting HOME — guarantees HOME cannot leak back in
  // via some other inherited mechanism, matching a genuinely HOME-less
  // automation invocation.
  const fullEnv = {
    PATH: `${extraPath}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    ...env,
  };
  delete fullEnv.HOME;
  return spawnSync('bash', [INSTALL_SH], { env: fullEnv, encoding: 'utf8' });
}

describe('deploy/install.sh — headless / HOME-unset automation context (lr-f580b9)', { skip: !CAN_RUN ? 'requires root + nobody account' : false }, () => {
  let workDir;
  let upstreamRepo;

  before(() => {
    workDir = mkdtempSync(join(tmpdir(), 'clagentic-headless-'));
    // Real upstream repo to clone/fetch from, seeded with this repo's own
    // package.json/package-lock.json (zero declared deps) so `npm ci` runs
    // for real without needing network access.
    upstreamRepo = join(workDir, 'upstream.git');
    mkdirSync(upstreamRepo, { recursive: true });
    execSync(`git init -q "${upstreamRepo}"`);
    execSync(`git -C "${upstreamRepo}" config user.email test@example.invalid`);
    execSync(`git -C "${upstreamRepo}" config user.name test`);
    mkdirSync(join(upstreamRepo, 'deploy'), { recursive: true });
    writeFileSync(
      join(upstreamRepo, 'deploy', 'clagentic-triage-run.template'),
      'cd "@@INSTALL_DIR@@"\nexec "@@NODE_BIN@@" src/cli.js watch\n',
    );
    writeFileSync(
      join(upstreamRepo, 'deploy', 'clagentic-triage.service.template'),
      '[Service]\nUser=@@RUN_USER@@\nGroup=@@RUN_GROUP@@\nWorkingDirectory=@@INSTALL_DIR@@\n',
    );
    copyFileSync(join(REPO_ROOT, 'package.json'), join(upstreamRepo, 'package.json'));
    copyFileSync(join(REPO_ROOT, 'package-lock.json'), join(upstreamRepo, 'package-lock.json'));
    execSync(`git -C "${upstreamRepo}" add -A`);
    execSync(`git -C "${upstreamRepo}" commit -q -m init`);
    execSync(`git -C "${upstreamRepo}" branch -M main`);
  });

  after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('confirms the real failure mode: git config --global aborts with HOME unset', () => {
    // Sanity check that the test harness genuinely reproduces the live
    // failure this suite exists to guard against, independent of
    // install.sh — proves an unset HOME (not empty-string HOME) is what
    // trips git, matching the exact PR #27 failure.
    const env = {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    };
    const result = spawnSync('git', ['config', '--global', '--add', 'safe.directory', '/tmp/whatever'], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, 'expected git config --global to fail with HOME unset');
    assert.match(result.stderr, /HOME.*not set|failed to expand user dir/i);
  });

  it('install.sh completes git-sync AND npm ci with HOME unset', () => {
    const caseDir = join(workDir, 'headless-install');
    const codeDir = join(caseDir, 'code');
    mkdirSync(caseDir, { recursive: true });

    const result = runInstallWithoutHome(
      {
        ...sandboxEnv(caseDir),
        CLAGENTIC_TRIAGE_GIT_REMOTE: upstreamRepo,
        CLAGENTIC_TRIAGE_GIT_REF: 'main',
        CLAGENTIC_TRIAGE_RUN_USER: 'nobody',
        CLAGENTIC_TRIAGE_RUN_GROUP: 'nogroup',
        CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        TMPDIR: caseDir,
      },
      makeFakeSystemCommands(caseDir),
    );

    assert.equal(result.status, 0, `install.sh failed with HOME unset: ${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stderr, /HOME.*not set/i, 'no subtool should trip on a missing HOME');
    assert.doesNotMatch(result.stdout, /HOME.*not set/i);

    const repoSha = execSync(`git -C "${codeDir}" rev-parse HEAD`, { encoding: 'utf8' }).trim();
    assert.match(repoSha, /^[0-9a-f]{40}$/);
    assert.equal(readFileSync(join(codeDir, '.installed-sha'), 'utf8').trim(), repoSha);

    // npm ci ran for real against a zero-dependency package-lock.json. It makes
    // no node_modules then, so the pinned cache directory shows that it did
    // not fall back to a HOME-relative default.
    assert.ok(existsSync(join(codeDir, '.npm-cache')));
  });
});
