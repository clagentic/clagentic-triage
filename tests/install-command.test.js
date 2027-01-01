/**
 * The `clagentic-triage` command on the path (DD-022): installed by the real
 * deploy/install.sh into a temporary bin directory, then run. The installed CLI
 * is a stand-in that reports who and where it runs and what it was given.
 * Changing the user needs root, so elsewhere these rows are skipped.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, copyFileSync,
  symlinkSync, lstatSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sandboxEnv } from './fixtures/install-bin-dir.js';

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy');
const COMMAND = 'clagentic-triage';
// Only root goes on to ask `id`, and a missing command or user reads as empty.
const asRoot = process.getuid?.() === 0;
const id = (flag) => (asRoot && spawnSync('id', [flag, 'nobody'], { encoding: 'utf8' }).stdout?.trim()) || '';
const SERVICE = { user: 'nobody', uid: Number(id('-u') || NaN), gid: Number(id('-g') || NaN) };
const group = id('-gn');
const skip = Number.isNaN(SERVICE.uid) ? 'needs root and the user nobody to change the user' : false;

const STAND_IN = `#!/bin/bash
echo "uid=$(id -u)"
echo "cwd=$PWD"
env | cut -d= -f1 | sort | tr '\\n' ' '; echo
echo "HOME=$HOME"
echo "ENV_FILE=\${CLAGENTIC_TRIAGE_ENV_FILE-}"
for a in "$@"; do printf 'arg=<%s>\\n' "$a"; done
printf 'stdin=%s\\n' "$(cat)"
: > out/written
[ "\${!#}" != fail ] || exit 7
`;

describe('deploy/install.sh — the command on the path', { skip }, () => {
  let work;

  before(() => {
    work = mkdtempSync(join(tmpdir(), 'triage-command-'));
    chmodSync(work, 0o755);
  });

  after(() => rmSync(work, { recursive: true, force: true }));

  function write(path, text, mode = 0o755) {
    writeFileSync(path, text);
    chmodSync(path, mode);
  }

  /** A directory with a checkout, stubs for what would touch the host, and an installer run. */
  function host(name) {
    const root = join(work, name);
    const paths = {
      root,
      installDir: join(root, 'install dir'),
      codeDir: join(root, 'code dir'),
      binDir: join(root, 'bin'),
      stubs: join(root, 'stubs'),
      envFile: join(root, 'triage.env'),
      standIn: join(root, 'stand-in'),
    };
    for (const dir of [root, paths.installDir, paths.codeDir, join(paths.codeDir, '.git'), join(paths.codeDir, 'deploy'),
      join(paths.installDir, 'out'), paths.binDir, paths.stubs, join(root, 'units')]) {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o755);
    }
    chmodSync(join(paths.installDir, 'out'), 0o777);
    for (const file of ['clagentic-triage-command.template', 'clagentic-triage-run.template', 'clagentic-triage.service.template']) {
      copyFileSync(join(DEPLOY, file), join(paths.codeDir, 'deploy', file));
    }
    for (const stub of ['git', 'systemctl', 'chown', 'flock']) {
      write(join(paths.stubs, stub), '#!/bin/sh\nexit 0\n');
    }
    write(paths.standIn, STAND_IN);
    write(paths.envFile, 'X=1\n', 0o644);
    paths.install = () => {
      const result = spawnSync('bash', [join(DEPLOY, 'install.sh')], {
        encoding: 'utf8',
        env: {
          ...sandboxEnv(root),
          PATH: `${paths.stubs}:${process.env.PATH}`,
          HOME: root,
          TMPDIR: root,
          CLAGENTIC_TRIAGE_CODE_DIR: paths.codeDir,
          CLAGENTIC_TRIAGE_INSTALL_DIR: paths.installDir,
          CLAGENTIC_TRIAGE_BIN_DIR: paths.binDir,
          CLAGENTIC_TRIAGE_SYSTEMD_UNIT_DIR: join(root, 'units'),
          CLAGENTIC_TRIAGE_RUN_USER: SERVICE.user,
          CLAGENTIC_TRIAGE_RUN_GROUP: group,
          CLAGENTIC_TRIAGE_NODE_BIN: paths.standIn,
          CLAGENTIC_TRIAGE_ENV_FILE: paths.envFile,
          CLAGENTIC_TRIAGE_SKIP_NPM_CI: '1',
          CLAGENTIC_TRIAGE_FORCE_UPDATE: '1',
        },
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      return result.stdout;
    };
    return paths;
  }

  it('AC13: runs as the service user in the install directory, with the caller\'s file and nothing of its environment', () => {
    const paths = host('run');
    paths.install();
    const command = join(paths.binDir, COMMAND);
    const installed = statSync(command);
    assert.deepEqual([installed.uid, installed.mode & 0o777], [0, 0o755]);
    const callerDir = join(paths.root, 'caller');
    mkdirSync(callerDir, { mode: 0o700 });
    write(join(callerDir, '-an answer.md'), 'only root reads this', 0o600);
    const run = (args, options = {}) => spawnSync(command, args, {
      cwd: callerDir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/root', SECRET: 'x' }, ...options,
    });

    const given = ['reply', 'owner/repo', '42', '--body-file', '-an answer.md', 'it\'s "quoted"', '-x'];
    const result = run(given);

    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.deepEqual(lines.slice(0, 2), [`uid=${SERVICE.uid}`, `cwd=${paths.installDir}`]);
    const ownOfShell = ['PWD', 'SHLVL', '_'];
    assert.deepEqual(
      lines[2].trim().split(' ').filter((n) => !ownOfShell.includes(n)),
      ['CLAGENTIC_TRIAGE_ENV_FILE', 'HOME', 'LANG', 'PATH'],
    );
    assert.notEqual(lines[3], 'HOME=/root');
    assert.equal(lines[4], `ENV_FILE=${paths.envFile}`);
    assert.deepEqual(
      lines.filter((l) => l.startsWith('arg=')),
      [`${paths.codeDir}/src/cli.js`, ...given.map((a) => (a === '-an answer.md' ? '-' : a))].map((a) => `arg=<${a}>`),
    );
    assert.ok(lines.includes('stdin=only root reads this'), result.stdout);
    assert.equal(statSync(join(paths.installDir, 'out', 'written')).uid, SERVICE.uid);

    assert.equal(run(['fail']).status, 7);
    assert.match(run(['review'], { input: 'piped' }).stdout, /stdin=piped/);

    // As the service user it runs directly; any other caller is turned away.
    const direct = run(['review'], { cwd: paths.root, uid: SERVICE.uid, gid: SERVICE.gid });
    assert.equal(direct.status, 0, direct.stderr);
    const other = run(['review'], { cwd: paths.root, uid: 1, gid: 1 });
    assert.deepEqual([other.status, other.stderr], [1, `clagentic-triage: only root or the user ${SERVICE.user} can run this\n`]);
    assert.equal(other.stdout, '');
    assert.equal(run(['reply', '--body-file', 'absent']).status, 1);
  });

  const TARGETS = [
    {
      name: 'a symbolic link is replaced and its destination unchanged',
      make: (target, paths) => {
        write(join(paths.root, 'elsewhere'), 'theirs\n');
        symlinkSync(join(paths.root, 'elsewhere'), target);
      },
      replaced: true,
    },
    {
      name: 'an older command of ours is replaced',
      make: (target) => write(target, '#!/bin/sh\n# clagentic-triage:command\nexit 3\n'),
      replaced: true,
    },
    { name: 'a foreign file is left alone', make: (target) => write(target, '#!/bin/sh\nexit 3\n'), replaced: false },
  ];
  for (const [index, row] of TARGETS.entries()) {
    it(`AC14: ${row.name}`, () => {
      const paths = host(`target-${index}`);
      const target = join(paths.binDir, COMMAND);
      row.make(target, paths);

      const log = paths.install();

      assert.ok(!lstatSync(target).isSymbolicLink());
      assert.equal(readFileSync(target, 'utf8').includes('src/cli.js'), row.replaced);
      assert.equal(/leaving .* alone/.test(log), !row.replaced);
      if (index === 0) assert.equal(readFileSync(join(paths.root, 'elsewhere'), 'utf8'), 'theirs\n');
    });
  }
});
