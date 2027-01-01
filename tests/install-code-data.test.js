/**
 * The program and the data of an installed service live in two folders with two
 * owners (DD-023). The real deploy/install.sh installs the real program from a
 * local git remote into temporary folders; systemctl, npm and account creation
 * are stubs. The service's user is `nobody`, and giving a folder to it needs
 * root, so elsewhere these rows are skipped.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, appendFileSync, chmodSync, chownSync, cpSync, rmSync,
  readFileSync, readdirSync, existsSync, statSync, lstatSync, symlinkSync, realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sandboxEnv } from './fixtures/install-bin-dir.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_SH = join(REPO_ROOT, 'deploy', 'install.sh');

const asRoot = process.getuid?.() === 0;
const idOf = (flag) => Number((asRoot && spawnSync('id', [flag, 'nobody'], { encoding: 'utf8' }).stdout?.trim()) || NaN);
const SERVICE = { user: 'nobody', group: 'nogroup', uid: idOf('-u'), gid: idOf('-g') };
const skip = Number.isNaN(SERVICE.uid) ? 'needs root and the user nobody' : false;

function write(path, text, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', ...options });
}

const asService = (command, args, cwd = '/') =>
  run(command, args, { cwd, uid: SERVICE.uid, gid: SERVICE.gid, env: { PATH: process.env.PATH, HOME: '/' } });

function git(repo, ...args) {
  const result = run('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args]);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Every file below `path` with what a run may not alter: content, owner, rights. */
function snapshot(...paths) {
  const out = {};
  const visit = (path) => {
    const s = statSync(path);
    if (s.isDirectory()) return readdirSync(path).forEach((name) => visit(join(path, name)));
    out[path] = [readFileSync(path, 'utf8'), s.uid, s.gid, s.mode];
  };
  paths.forEach(visit);
  return out;
}

/** Names the history holds and the present tree no longer does. */
const GONE = ['-dash', 'docs/a b.md', 'docs/line\nbreak'];

/** Every entry below `path`, with what a removal or a change of it would alter. */
const listing = (path) => run('find', [path, '-printf', '%p %y %U %G %m %s %l\\0']).stdout.split('\0').sort();

describe('deploy/install.sh — code folder and data folder', { skip }, () => {
  let work;
  let upstream;

  before(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), 'triage-folders-')));
    chmodSync(work, 0o755);
    upstream = join(work, 'upstream');
    const parts = ['src', 'deploy', 'docs', 'package.json', 'package-lock.json'];
    for (const part of parts) {
      cpSync(join(REPO_ROOT, part), join(upstream, part), { recursive: true });
    }
    run('git', ['init', '-q', '-b', 'main', upstream]);
    for (const name of GONE) write(join(upstream, name), 'gone\n');
    git(upstream, 'add', '--', ...parts, ...GONE);
    git(upstream, 'commit', '-q', '-m', 'init');
    git(upstream, 'rm', '-q', '--', ...GONE);
    git(upstream, 'commit', '-q', '-m', 'drop');
  });

  after(() => rmSync(work, { recursive: true, force: true }));

  function newCommit() {
    appendFileSync(join(upstream, 'src', 'cli.js'), '// next\n');
    git(upstream, 'commit', '-q', '-a', '-m', 'next');
  }

  function host(name) {
    const root = join(work, name);
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    const env = {
      ...sandboxEnv(root),
      CLAGENTIC_TRIAGE_BIN_DIR: join(root, 'bin'),
    };
    const h = {
      root,
      env,
      stubs: join(root, 'stubs'),
      code: env.CLAGENTIC_TRIAGE_CODE_DIR,
      data: env.CLAGENTIC_TRIAGE_INSTALL_DIR,
      unit: join(env.CLAGENTIC_TRIAGE_SYSTEMD_UNIT_DIR, 'triage-test.service'),
      command: join(env.CLAGENTIC_TRIAGE_BIN_DIR, 'clagentic-triage'),
      calls: join(root, 'calls.log'),
      npmFails: join(root, 'npm-fails'),
    };
    const { stubs } = h;
    const logged = (tool, rest) => write(join(stubs, tool),`#!/bin/sh\necho "${tool} $*" >> "${h.calls}"\n${rest}\n`, 0o755);
    logged('systemctl', '[ "$1" != show ] || echo loaded');
    logged('npm', `[ ! -e "${h.npmFails}" ]`);
    logged('useradd', '');
    logged('groupadd', '');
    write(env.CLAGENTIC_TRIAGE_ENV_FILE, 'X=1\n');

    h.install = (extra = {}, umask = '022') => run('bash', ['-c', `umask ${umask}; exec bash "$0"`, INSTALL_SH], {
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        HOME: root,
        TMPDIR: root,
        CLAGENTIC_TRIAGE_GIT_REMOTE: upstream,
        CLAGENTIC_TRIAGE_SERVICE_NAME: 'triage-test',
        CLAGENTIC_TRIAGE_RUN_USER: SERVICE.user,
        CLAGENTIC_TRIAGE_RUN_GROUP: SERVICE.group,
        CLAGENTIC_TRIAGE_NODE_BIN: process.execPath,
        ...h.env,
        ...extra,
      },
    });
    h.installed = (...args) => {
      const result = h.install(...args);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      return result.stdout;
    };
    h.restarts = () => (existsSync(h.calls) ? readFileSync(h.calls, 'utf8') : '')
      .split('\n').filter((line) => line.startsWith('systemctl restart')).length;
    h.rendered = () => [h.unit, join(h.code, 'deploy', 'clagentic-triage-run'), h.command]
      .map((path) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
    return h;
  }

  /** The single folder of the version before, with traces that show what of it is used. */
  function oldInstall(h) {
    const trace = join(h.root, 'traces');
    mkdirSync(trace);
    chownSync(trace, SERVICE.uid, SERVICE.gid);
    assert.equal(run('git', ['clone', '-q', upstream, h.data]).status, 0);
    const leaves = (name) => write(join(trace, `run-${name}`), `#!/bin/sh\ntouch "${join(trace, name)}"\n`, 0o755);
    for (const name of ['fsmonitor', 'ssh']) leaves(name);
    git(h.data, 'config', 'core.fsmonitor', join(trace, 'run-fsmonitor'));
    git(h.data, 'config', 'core.sshCommand', join(trace, 'run-ssh'));
    for (const hook of ['post-checkout', 'post-merge', 'reference-transaction', 'post-index-change']) {
      write(join(h.data, '.git', 'hooks', hook), `#!/bin/sh\ntouch "${join(trace, hook)}"\n`, 0o755);
    }
    for (const template of readdirSync(join(h.data, 'deploy')).filter((f) => f.endsWith('.template'))) {
      appendFileSync(join(h.data, 'deploy', template), '\n# OLD-FOLDER\n');
    }
    write(join(h.data, 'src', 'cli.js'), 'throw new Error("OLD-FOLDER");\n');
    // A record of the current commit: a run that believed it would skip.
    write(join(h.data, '.installed-sha'), `${git(upstream, 'rev-parse', 'HEAD')}\n`);
    write(h.unit, `[Service]\nExecStart=${h.data}/deploy/clagentic-triage-run\n`);

    const queue = join(h.data, 'my-queue.jsonl');
    write(queue, `${JSON.stringify({ id: 'item-1', status: 'pending', event: { repo: 'owner/repo', number: 1 }, assessment: { verdict: 'queue', confidence: 0.5 }, queued_at: '2027-01-01T00:00:00Z' })}\n`, 0o600);
    write(join(h.data, '.triage', 'lifecycle-state.json'), '{}\n', 0o640);
    write(join(h.data, 'app.pem'), 'not a key\n', 0o600);
    write(join(h.data, 'triage.config.json'), JSON.stringify({ pending_queue: queue }), 0o640);
    // A lock of a process that is gone, and what a broken-off rewrite leaves.
    write(`${queue}.lock`, JSON.stringify({ pid: 999999999, acquired_at: '2027-01-01T00:00:00Z' }), 0o600);
    write(`${queue}.123.0123abcd.tmp`, '', 0o600);
    // What that version made itself, and files only the history names.
    for (const name of ['.npm-cache/entry', 'node_modules/dep/index.js', 'deploy/clagentic-triage-run', ...GONE]) {
      write(join(h.data, name), 'old\n');
    }
    assert.equal(run('chown', ['-R', `${SERVICE.user}:${SERVICE.group}`, h.data]).status, 0);
    const data = ['.triage', 'app.pem', 'my-queue.jsonl', 'my-queue.jsonl.123.0123abcd.tmp', 'my-queue.jsonl.lock', 'triage.config.json'];
    const kept = () => snapshot(...data.map((name) => join(h.data, name)), h.env.CLAGENTIC_TRIAGE_ENV_FILE);
    return { queue, data, kept, traces: () => readdirSync(trace).filter((f) => !f.startsWith('run-')) };
  }

  it('AC1 AC2 AC3 AC4 AC7: over a single-folder install, installs from the remote and leaves the data as it was', () => {
    const h = host('update');
    const old = oldInstall(h);
    const before = old.kept();

    const log = h.installed();

    assert.deepEqual(old.traces(), []);
    const [unit, wrapper, command] = h.rendered();
    assert.doesNotMatch(unit + wrapper + command, /OLD-FOLDER/);
    assert.ok(wrapper.includes(`${h.code}/src/cli.js watch`), wrapper);
    assert.ok(command.includes(`CODE_DIR=${h.code}\n`), command);
    // Only the data is left, and each removed name was logged after the start.
    assert.deepEqual(readdirSync(h.data).sort(), old.data);
    const lines = log.split('\n');
    const at = (text) => lines.findIndex((l) => l.endsWith(`] ${text}`));
    const started = lines.findIndex((l) => l.includes('] active after '));
    for (const name of ['.git', '.installed-sha', '.npm-cache', 'node_modules', 'deploy', 'src', 'package.json', '-dash']) {
      assert.ok(at(`removing ${name}`) > started && started >= 0, `${name}\n${log}`);
    }
    assert.ok(at('old program files removed') > at('removing .git'), log);
    assert.equal(h.restarts(), 1);
    assert.deepEqual(old.kept(), before);

    // The unit starts everything as the service's user.
    assert.match(unit, new RegExp(`^User=${SERVICE.user}$`, 'm'));
    assert.deepEqual(unit.split('\n').filter((l) => /^Exec/.test(l)), [`ExecStart="${h.code}/deploy/clagentic-triage-run"`]);
    const verify = run('systemd-analyze', ['verify', h.unit]);
    if (!verify.error) assert.doesNotMatch(verify.stdout + verify.stderr, /triage-test/);

    // The service's user reads the program and can write none of it.
    const program = [h.code, h.unit, h.command];
    assert.equal(asService('find', [...program, '-writable']).stdout, '');
    const unreadable = asService('find', [...program, '!', '-type', 'l', '!', '-readable']);
    assert.deepEqual([unreadable.status, unreadable.stdout], [0, '']);
    for (let dir = dirname(h.code); dir !== dirname(work); dir = dirname(dir)) {
      assert.notEqual(asService('test', ['-w', dir]).status, 0, dir);
    }

    // The started program reads the config and rewrites the queue it names.
    const rejected = run(h.command, ['reject', 'item-1']);
    assert.equal(rejected.status, 0, rejected.stderr);
    assert.equal(JSON.parse(readFileSync(old.queue, 'utf8')).status, 'rejected');
    assert.equal(statSync(old.queue).uid, SERVICE.uid);

    const rendered = h.rendered();
    assert.match(h.installed(), /skip/);
    assert.equal(h.restarts(), 1);
    assert.deepEqual(h.rendered(), rendered);
    newCommit();
    h.installed();
    assert.equal(h.restarts(), 2);
    write(h.unit, `[Service]\nExecStart=${h.data}/deploy/clagentic-triage-run\n`);
    h.installed();
    assert.equal(h.restarts(), 3);
    assert.deepEqual(h.rendered(), rendered);
  });

  /** An old single folder with one thing changed: nothing in it may be removed. */
  const add = (name, make = (path) => write(path, 'mine\n')) => (h) => {
    oldInstall(h);
    make(join(h.data, name));
  };
  const without = (...names) => (h) => {
    oldInstall(h);
    for (const name of names) rmSync(join(h.data, name), { recursive: true });
  };
  const STAYS = [
    { name: 'an unknown file at its top', change: add('notes.txt'), says: 'notes.txt' },
    { name: 'an unknown file in deploy/', change: add('deploy/local.env'), says: 'deploy/local.env' },
    { name: 'an unknown empty folder in src/', change: add('src/mine', (p) => mkdirSync(p)), says: 'src/mine' },
    { name: 'an unknown link in docs/', change: add('docs/mine', (p) => symlinkSync('/', p)), says: 'docs/mine' },
    { name: 'an unknown name with a space', change: add('my notes'), says: 'my\\ notes' },
    { name: 'an unknown name with a leading dash', change: add('-rf'), says: '-rf' },
    { name: 'an unknown name with a line break', change: add('docs/two\nlines'), says: "$'docs/two\\nlines'" },
    {
      name: 'a folder the service\'s user cannot look into',
      change: (h) => {
        oldInstall(h);
        mkdirSync(join(h.data, 'src', 'locked'), { mode: 0o700 });
      },
      log: /could not look through all of .*no old program file is removed/,
    },
    { name: 'no .git', change: without('.git') },
    { name: 'no .installed-sha', change: without('.installed-sha') },
    { name: 'only data', change: without('.git', '.installed-sha', '.npm-cache', 'node_modules', 'deploy', 'src', 'docs') },
    {
      name: 'a service that does not become active',
      change: (h) => {
        oldInstall(h);
        write(join(h.stubs, 'systemctl'), '#!/bin/sh\n[ "$1" != is-active ]\n', 0o755);
        write(join(h.stubs, 'sleep'), '#!/bin/sh\n', 0o755);
      },
    },
    {
      name: 'CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1',
      change: (h) => {
        oldInstall(h);
        return { CLAGENTIC_TRIAGE_SKIP_SYSTEMD: '1' };
      },
    },
    {
      name: 'a run that skips',
      change: (h) => {
        oldInstall(h);
        h.installed();
        mkdirSync(join(h.data, '.git'));
        write(join(h.data, '.installed-sha'), 'old\n');
      },
      log: /\] skip /,
    },
  ];
  for (const [index, row] of STAYS.entries()) {
    it(`old program files stay with ${row.name}`, () => {
      const h = host(`stays-${index}`);
      const extra = row.change(h) ?? {};
      const before = listing(h.data);

      const log = h.installed(extra);

      assert.deepEqual(listing(h.data), before);
      assert.doesNotMatch(log, /\] removing /);
      if (row.says) {
        assert.match(log, /none is removed/);
        assert.ok(log.split('\n').some((l) => l.endsWith(`]   ${row.says}`)), log);
      } else if (row.log) {
        assert.match(log, row.log);
      } else {
        assert.doesNotMatch(log, /program file/);
      }
    });
  }

  it('a link in place of a program folder is removed and what it leads to is not touched', () => {
    const h = host('linked-src');
    oldInstall(h);
    const outside = join(h.root, 'outside');
    write(join(outside, 'cli.js'), 'outside\n');
    assert.equal(run('chown', ['-R', `${SERVICE.user}:${SERVICE.group}`, outside]).status, 0);
    const before = listing(outside);
    rmSync(join(h.data, 'src'), { recursive: true });
    symlinkSync(outside, join(h.data, 'src'));

    assert.match(h.installed(), /old program files removed/);

    assert.equal(existsSync(join(h.data, 'src')), false);
    assert.deepEqual(listing(outside), before);
  });

  it('a file the service\'s user cannot remove leaves the removal to the next install', () => {
    const h = host('cannot-remove');
    oldInstall(h);
    chownSync(join(h.data, 'docs'), 0, 0);

    assert.match(h.installed(), /is not complete; the next install tries again/);
    for (const name of ['.git', '.installed-sha', 'docs']) assert.ok(existsSync(join(h.data, name)), name);

    chownSync(join(h.data, 'docs'), SERVICE.uid, SERVICE.gid);
    newCommit();
    assert.match(h.installed(), /old program files removed/);
    assert.equal(existsSync(join(h.data, '.git')), false);
  });

  function inSticky(h, ...below) {
    const shared = join(h.root, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    return { CLAGENTIC_TRIAGE_CODE_DIR: join(shared, ...below) };
  }

  /** The installer gives the link itself away, never what it leads to. */
  function linkedDataFolder(h) {
    const target = join(h.root, 'target');
    mkdirSync(target);
    mkdirSync(dirname(h.data));
    symlinkSync(target, h.data);

    h.installed({ CLAGENTIC_TRIAGE_INSTALL_DIR: `${h.data}/` });

    assert.equal(statSync(target).uid, 0);
    assert.equal(lstatSync(h.data).uid, SERVICE.uid);
  }

  const FOLDERS = [
    { name: 'lies in the data folder', set: (h) => ({ CLAGENTIC_TRIAGE_CODE_DIR: join(h.data, 'code') }) },
    { name: 'is the data folder', set: (h) => ({ CLAGENTIC_TRIAGE_CODE_DIR: h.data }) },
    { name: 'holds the data folder', set: (h) => ({ CLAGENTIC_TRIAGE_CODE_DIR: dirname(h.data) }) },
    { name: 'lies directly in a sticky folder that everybody can write', set: (h) => inSticky(h, 'code') },
    { name: 'has such a sticky folder further up and the next folder missing', set: (h) => inSticky(h, 'absent', 'code') },
    {
      name: 'belongs to the service\'s user',
      set: (h) => {
        mkdirSync(h.code);
        chownSync(h.code, SERVICE.uid, SERVICE.gid);
      },
    },
    {
      name: 'has a folder above it that the service\'s group can write',
      set: (h) => {
        const above = join(h.root, 'shared');
        mkdirSync(above);
        chownSync(above, 0, SERVICE.gid);
        chmodSync(above, 0o775);
        return { CLAGENTIC_TRIAGE_CODE_DIR: join(above, 'code') };
      },
    },
    { title: 'a link at the data folder\'s path: what it leads to keeps its owner', run: linkedDataFolder },
  ];
  for (const [index, row] of FOLDERS.entries()) {
    it(row.title ?? `AC5: a code folder that ${row.name} stops the run before anything changes`, () => {
      const h = host(`folders-${index}`);
      if (row.run) return row.run(h);
      mkdirSync(h.data, { recursive: true });
      const folder = row.set(h)?.CLAGENTIC_TRIAGE_CODE_DIR ?? h.code;
      const files = () => run('find', [h.root, '-printf', '%p %U %m\\n']).stdout;
      const before = files();

      const result = h.install({ CLAGENTIC_TRIAGE_CODE_DIR: folder });

      assert.notEqual(result.status, 0);
      const lines = (result.stdout + result.stderr).trim().split('\n');
      assert.equal(lines.length, 1, lines.join('\n'));
      assert.ok(lines[0].includes(`cannot use the code folder ${folder}:`), lines[0]);
      assert.equal(files(), before);
    });
  }

  it('AC6: a failed clone leaves the old install, and the next run completes', () => {
    const h = host('clone-fails');
    oldInstall(h);
    const unit = readFileSync(h.unit, 'utf8');

    assert.notEqual(h.install({ CLAGENTIC_TRIAGE_GIT_REMOTE: join(h.root, 'absent') }).status, 0);

    assert.deepEqual(h.rendered(), [unit, null, null]);
    assert.equal(h.restarts(), 0);
    assert.deepEqual(readdirSync(h.root).filter((f) => f.startsWith('code') && f !== 'code.lock'), []);
    h.installed();
    assert.equal(h.restarts(), 1);
  });

  it('AC6: a failed dependency step leaves unit, wrapper and command, and the next run completes', () => {
    const h = host('npm-fails');
    h.installed();
    const rendered = h.rendered();
    write(h.npmFails, '');

    assert.notEqual(h.install({ CLAGENTIC_TRIAGE_FORCE_UPDATE: '1' }).status, 0);

    assert.deepEqual(h.rendered(), rendered);
    assert.equal(h.restarts(), 1);
    rmSync(h.npmFails);
    h.installed();
    assert.equal(h.restarts(), 2);
  });

  it('AC8: under umask 077, with a space and a symbolic link in the code folder path, wrapper and command start the program', () => {
    const h = host('paths');
    mkdirSync(join(h.root, 'real place'));
    symlinkSync(join(h.root, 'real place'), join(h.root, 'link'));
    h.env.CLAGENTIC_TRIAGE_CODE_DIR = join(h.root, 'link', 'code dir');
    const code = join(h.root, 'real place', 'code dir');

    h.installed({}, '077');

    assert.equal(statSync(h.data).uid, SERVICE.uid);
    // Found only from the data folder; only the program's main function reads it.
    write(join(h.data, 'triage.config.json'), 'not json');
    const wrapper = asService(join(code, 'deploy', 'clagentic-triage-run'), []);
    const command = run(h.command, ['review']);
    for (const result of [wrapper, command]) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Failed to parse config file .*triage\.config\.json/);
    }
  });

  /** What a finished install holds no longer answers the settings, or a file of it is gone. */
  const STALE = [
    {
      name: 'data folder',
      change: (h) => ({ CLAGENTIC_TRIAGE_INSTALL_DIR: join(h.root, 'data2') }),
      holds: (set) => [`WorkingDirectory=${set}\n`, `cd ${set}\n`, `INSTALL_DIR=${set}\n`],
    },
    {
      name: 'env file',
      change: (h) => {
        const file = join(h.root, 'other.env');
        write(file, 'X=2\n');
        return { CLAGENTIC_TRIAGE_ENV_FILE: file };
      },
      holds: (set) => [`EnvironmentFile=-${set}\n`, null, `ENV_FILE=${set}\n`],
    },
    {
      name: 'run user',
      change: () => ({ CLAGENTIC_TRIAGE_RUN_USER: 'daemon' }),
      holds: (set) => [`User=${set}\n`, null, `RUN_USER=${set}\n`],
    },
    {
      name: 'node path',
      change: (h) => {
        symlinkSync(process.execPath, join(h.root, 'node2'));
        return { CLAGENTIC_TRIAGE_NODE_BIN: join(h.root, 'node2') };
      },
      holds: (set) => [null, `exec ${set} `, `NODE_BIN=${set}\n`],
    },
    {
      name: 'key file setting',
      change: (h) => ({ CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE: join(h.root, 'app.pem') }),
      holds: (set) => [`PRIVATE_KEY_FILE=${set}\n`, null, `KEY_FILE=${set}\n`],
    },
    {
      name: 'command, deleted',
      change: (h) => {
        rmSync(h.command);
        return {};
      },
      holds: () => [null, null, 'src/cli.js'],
    },
  ];
  for (const [index, row] of STALE.entries()) {
    it(`a current commit with another ${row.name} installs again, and then skips`, () => {
      const h = host(`stale-${index}`);
      h.installed();
      const extra = row.change(h);

      h.installed(extra);

      assert.equal(h.restarts(), 2);
      const rendered = h.rendered();
      for (const [i, text] of row.holds(Object.values(extra)[0]).entries()) {
        if (text !== null) assert.ok(rendered[i]?.includes(text), `${text}\n${rendered[i]}`);
      }
      assert.match(h.installed(extra), /skip/);
      assert.equal(h.restarts(), 2);
    });
  }

  it('a command that is not ours is left alone and does not make an install stale', () => {
    const h = host('foreign-command');
    write(h.command, '#!/bin/sh\n', 0o755);
    h.installed();

    assert.match(h.installed(), /skip/);
    assert.equal(h.restarts(), 1);
    assert.equal(readFileSync(h.command, 'utf8'), '#!/bin/sh\n');
  });

  it('AC9: CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1 fills the code folder and makes no unit, user or command', () => {
    const h = host('no-systemd');

    h.installed({ CLAGENTIC_TRIAGE_SKIP_SYSTEMD: '1' });

    for (const part of ['.git', 'deploy/clagentic-triage-run']) assert.ok(existsSync(join(h.code, part)), part);
    assert.deepEqual(h.rendered().filter((_, i) => i !== 1), [null, null]);
    assert.deepEqual(readFileSync(h.calls, 'utf8'), 'npm ci --omit=dev\n');
  });
});
