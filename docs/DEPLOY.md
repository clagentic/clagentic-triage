# clagentic:triage — Install & Update as a systemd service

This document covers running clagentic:triage as a long-lived `watch` process
under systemd. For quick local runs or a single one-shot `run` invocation you
don't need any of this — see the [README Quickstart](../README.md#quickstart).

The install process lives in `deploy/` and is a single idempotent script:
running it the first time installs the service; running it again updates in
place, skipping work when the target source revision is already installed
and the service is healthy. There is no separate "install" vs "update"
command — `deploy/install.sh` is both.

## Two folders

| Folder | Setting (default) | Holds | Belongs to |
|---|---|---|---|
| code folder | `CLAGENTIC_TRIAGE_CODE_DIR` (`/usr/local/lib/clagentic-triage`) | git checkout, `node_modules`, npm cache, the record of the installed commit (`.installed-sha`), the rendered run wrapper | the installing user |
| data folder | `CLAGENTIC_TRIAGE_INSTALL_DIR` (`/opt/clagentic-triage`) | `triage.config.json`, the queue, `.triage/`, a key file you put there | the service's user |

The service runs the program from the code folder, with the data folder as its
working directory. Every process the unit starts runs as the service's user.

The installer works with git, npm and templates in the code folder only. In the
data folder it runs no git command, executes nothing and reads no file. It
creates the data folder when it is missing and gives that folder itself to the
service's user; it changes the owner of nothing inside it.

Code folder and data folder must be apart: neither is the other nor lies in it.
Neither the code folder nor a folder above it may belong to the service's user or
be writable by that user, its group or everybody. One exception: a folder with
the sticky bit further up is fine when the next folder below it on the path
exists already and does not belong to the service's user. The exception does not
hold for the folder that directly holds the code folder and its lock file.
Otherwise the installer stops with one line that names the folder, before it
changes anything. A
symbolic link in the path is resolved first. The installer writes with
umask 022, whatever umask it is started with. Its lock file lies beside the code
folder (`<code folder>.lock`).

## What's in `deploy/`

| File | Purpose |
|---|---|
| `deploy/install.sh` | The installer/updater. Idempotent — safe to run on every deploy. |
| `deploy/clagentic-triage.service.template` | systemd unit **template**. Rendered at install time with host-specific values substituted from env config — never commit a rendered copy. |
| `deploy/clagentic-triage-run.template` | Run-wrapper **template** invoked by the unit's `ExecStart`. Also rendered at install time. |
| `deploy/clagentic-triage-command.template` | The `clagentic-triage` command on the path, rendered into `CLAGENTIC_TRIAGE_BIN_DIR`. |
| `deploy/.env.example` | Every installer knob, documented, with generic defaults. Copy to `deploy/.env` (or export the vars) and customize per host. |

Everything under `deploy/` is generic — no hostnames, install paths, tokens,
org/repo names, or usernames are hardcoded anywhere in the repo. Templates use
`@@PLACEHOLDER@@` tokens substituted by `install.sh` from `CLAGENTIC_TRIAGE_*`
env vars (see `deploy/.env.example` for the full list and defaults).

## First install

1. Create the runtime env file referenced by `CLAGENTIC_TRIAGE_ENV_FILE`
   (default `/etc/clagentic-triage/triage.env`) containing the app's own
   config — `CLAGENTIC_TRIAGE_GITHUB_TOKEN`, `CLAGENTIC_TRIAGE_ORG`, runner
   settings, etc. See the root [`.env.example`](../.env.example) and
   [docs/CONFIG.md](CONFIG.md) for the full app config reference. This is a
   separate concern from the installer knobs below — the installer only
   wires the systemd unit to read this file, it never creates or edits it.
2. Set installer env vars as needed (see `deploy/.env.example`) — at minimum
   you'll usually override `CLAGENTIC_TRIAGE_CODE_DIR`,
   `CLAGENTIC_TRIAGE_INSTALL_DIR` and
   `CLAGENTIC_TRIAGE_GIT_REMOTE`/`CLAGENTIC_TRIAGE_GIT_REF` if not using the
   defaults.
3. Run the installer (needs root or sudo for `/etc/systemd/system`, the two
   folders, and to create the service user — see below):
   ```
   curl -fsSL https://raw.githubusercontent.com/clagentic/clagentic-triage/main/deploy/install.sh | sudo -E bash
   ```
   or, from a local clone:
   ```
   sudo -E bash deploy/install.sh
   ```

`HOME` is guaranteed to be set before any subtool runs: if the invoking
environment has no `HOME` at all (headless automation with no PAM session), the
installer sets it to a throwaway per-run temp directory first. `npm ci`'s cache
location is pinned with `npm_config_cache` (default
`${CLAGENTIC_TRIAGE_CODE_DIR}/.npm-cache`, override with
`CLAGENTIC_TRIAGE_NPM_CACHE_DIR`), so it does not depend on `HOME`.

A run takes these steps in order: clone (first run) or fetch into the code
folder; create the service account if missing; `npm ci --omit=dev`; create the
data folder if missing; render the run wrapper, the unit and the command; reload
systemd, enable and restart the `clagentic-triage` unit (service name
configurable via `CLAGENTIC_TRIAGE_SERVICE_NAME`). A failure before the unit is
written leaves the unit and the command as they were, and the next run with the
cause gone completes the install. If the dependency step is what fails, the
running service goes on, but the code folder is already at the new commit and
may lack dependencies: run the installer again, successfully, before the next
start of the service or use of the command. A first clone is made in a
temporary folder beside the code folder and then renamed into place.

### Service user provisioning

The rendered systemd unit sets `User=`/`Group=` to
`CLAGENTIC_TRIAGE_RUN_USER`/`CLAGENTIC_TRIAGE_RUN_GROUP`. A unit referencing
an account that does not exist fails every start with systemd
`status=217/USER` and auto-restarts forever — install.sh prevents this by
provisioning the account itself, before ever rendering the unit:

- If the account already exists (e.g. you provisioned it separately, or set
  `CLAGENTIC_TRIAGE_RUN_USER`/`_GROUP` to an existing service account),
  install.sh detects this and does not touch it — safe to run repeatedly.
- If it is missing and `useradd`/`groupadd` are available (the installer is
  running as root), install.sh creates it: `groupadd --system
  ${RUN_GROUP}` then `useradd --system --no-create-home --shell
  /usr/sbin/nologin --gid ${RUN_GROUP} ${RUN_USER}`.
- If it is missing and creation is not permitted (not running as root, or
  `useradd`/`groupadd` unavailable), install.sh **fails loudly** with an
  actionable message rather than rendering a unit that can never start.
- Set `CLAGENTIC_TRIAGE_SKIP_USER_PROVISION=1` to make install.sh only
  preflight-verify the account exists (same loud failure if it's missing)
  instead of creating it — use this if account provisioning is handled by a
  separate config-management tool.

After provisioning (or verifying) the account, the installer gives the data
folder to it, so the service can write its runtime state there (e.g.
`.triage/*.jsonl` and `.triage/lifecycle-state.json`, written relative to the
unit's `WorkingDirectory`) without relaxing the unit's
`ProtectHome`/`ProtectSystem` hardening.

If the user or group is removed from the host later, systemd refuses the start
(`status=217/USER` or `216/GROUP`) and the start limit in the unit bounds the
repeats.

## Update

Run the same script again:

```
sudo -E bash /usr/local/lib/clagentic-triage/deploy/install.sh
```

(adjust the path if `CLAGENTIC_TRIAGE_CODE_DIR` was overridden). The run updates
that copy of the script with the rest of the checkout, so a change to the
installer itself takes effect from the next run.

The gate compares the checkout's HEAD commit against a marker file
(`.installed-sha` in the code folder) written by the previous successful
install, renders the unit, the wrapper and the command into a temporary folder and
compares them with the installed ones, and checks that the unit is active. It skips
all work (no restart) when all of this holds; otherwise it reinstalls dependencies,
re-renders templates, and restarts the unit.

Set `CLAGENTIC_TRIAGE_FORCE_UPDATE=1` to bypass the gate and force a
reinstall/restart regardless of state (e.g. to pick up an env file change
that doesn't move HEAD).

## Updating from a version with a single folder

Versions before the split kept the program and the data together in
`CLAGENTIC_TRIAGE_INSTALL_DIR`. Start the step from a fresh clone, with the
installer settings you normally use:

```
(
  new="$(mktemp -d)" && trap 'rm -rf "$new"' EXIT &&
  git clone https://github.com/clagentic/clagentic-triage "$new" &&
  sudo -E bash "$new/deploy/install.sh"
)
```

Do not start the `deploy/install.sh` that lies in the install directory.

The run makes a fresh clone in the code folder from
`CLAGENTIC_TRIAGE_GIT_REMOTE`, writes the unit, the wrapper and the command, and
restarts the service. Nothing is copied from the old checkout. The queue,
records, key file, config and env file stay where they are, unchanged, so a
config that names data by full path keeps working.

### The old program files are removed

The old program files in the data folder are no longer used. The installer
removes them as its last step, once the service is seen active and the record of
the installed commit is written. It does this only when the data folder holds
both `.git/` and `.installed-sha`, which only a single-folder version left there.
A run that skips, a run whose service did not become active and a run with
`CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1` remove nothing.

**Removed:** every path that the history of the checkout in the code folder has
ever held, and `.git/`, `.installed-sha`, `.npm-cache/`, `node_modules/` (at the
top of the data folder) and `deploy/clagentic-triage-run`. The log names each
top-level entry before it is removed. A file of yours that has the name of such a
path is removed with it. A link is removed itself and never followed.

**Stays,** at the top of the data folder: `.triage/`, `triage.config.json`, names
ending in `.pem` or `.jsonl`, and the lock and temporary files of the queue
beside such a `.jsonl` file.

**Anything else,** at any depth (for example a settings file you put into
`deploy/`, or a queue with another name): nothing at all is removed. The log
names up to ten of these paths and the install still succeeds. Move them
elsewhere, adjust the settings that name them, and run the installer with
`CLAGENTIC_TRIAGE_FORCE_UPDATE=1`. Or delete the program files by hand: the
entries listed under "Removed", never your own files.

The removal runs as the service's user. When it cannot remove everything, or
cannot look into a folder, the log says so, the install still succeeds, and the
next install that does not skip tries again.

**Going back.** Put the version you want on a branch of the remote, clone that
branch into a new folder, and run its `deploy/install.sh` with
`CLAGENTIC_TRIAGE_GIT_REF` set to that branch and
`CLAGENTIC_TRIAGE_FORCE_UPDATE=1`, so that it does not skip on its own record of
an earlier install. Between versions with two folders nothing more is needed.

A single-folder version needs, once the old program files are gone, a data folder
of its own: set `CLAGENTIC_TRIAGE_INSTALL_DIR` to a new or empty folder. After
the run, stop the service, copy your config, queue, `.triage/` and key file into
that folder keeping their owner and rights, change any setting that names them by
full path, and start the service. That version rewrites the unit, the wrapper and
the command; the code folder can then be deleted.

## The command on the path

The installer renders `clagentic-triage` into `CLAGENTIC_TRIAGE_BIN_DIR` (default
`/usr/local/bin`). It changes to the data folder and runs the CLI of the code folder as
`CLAGENTIC_TRIAGE_RUN_USER`, with that user's home and an otherwise clean environment:
`PATH`, `LANG`, `CLAGENTIC_TRIAGE_ENV_FILE` when that file exists, and
`CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE` when the installer had one. The caller's
environment and config do not reach it, and every file it writes belongs to the
service's user.

```
clagentic-triage review --json --older-than 1h
clagentic-triage reply <owner/repo> <number> --body-file answer.md --dry-run
```

- Root and the service's user can run it; anyone else gets one line and exit 1. The
  installer grants nobody that right.
- The file of `--body-file` is opened with the caller's rights, from the caller's
  directory, before the user is changed, and handed on as standard input. Other file
  arguments (`--config`, `--env-file`) are read by the service's user, relative to the
  data folder.
- The file belongs to the installing user and is replaced on each install. A file there
  that is not this command is left alone, with a line in the log.
- No command is installed with `CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1`.
- The installer that installs it is the one you run. A run that skips installs nothing;
  `CLAGENTIC_TRIAGE_FORCE_UPDATE=1` reinstalls.

## Manual CLI operations

Where the command on the path is installed, use it. The rest of this section is for
hosts without it.

The service gets its environment from the unit's `EnvironmentFile=`. A
one-off `clagentic-triage review`, `approve`, `override` or `reject` run from a
shell does not, so anything defined only in that file (for example
`CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE`) is missing and `approve` fails
to authenticate. Pass the same file with `--env-file`, from the data
folder and as the service user so the queue (`.triage/pending.jsonl`, relative
to the working directory) and the key file resolve exactly as they do for the
service:

```
cd "${CLAGENTIC_TRIAGE_INSTALL_DIR}"
sudo -u "${CLAGENTIC_TRIAGE_RUN_USER}" node "${CLAGENTIC_TRIAGE_CODE_DIR}/src/cli.js" approve <id> --env-file "${CLAGENTIC_TRIAGE_ENV_FILE}"
```

Use the values you installed with (see `deploy/.env.example` for the
defaults). `--env-file` works on every subcommand
(`review`, `approve`, `override`, `reject`, `state`, `run`, `watch`).

- `CLAGENTIC_TRIAGE_ENV_FILE=<path>` in the environment does the same as the
  flag; the flag wins when both are given.
- The file is read only when one of the two names it. There is no default path.
- Variables already set in the calling environment are not overwritten.
- A missing or unreadable file exits non-zero and names the path.
- Format: `KEY=VALUE` lines, `#` comments, optional matching quotes around the
  value. Multi-line values are not supported; point
  `CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE` at the PEM file instead.

`approve` and `override` apply the assessment's suggested labels after the
action classes run, regardless of `auto_label` (an operator decision is not a
queued suggestion). A label failure prints a warning and does not undo the
executed actions or stop the item from resolving.

## Automated deploy (post-merge)

`.clagentic/loadout/config.yaml` runs `deploy/install.sh` from
`merge.post_merge_steps` after every merge to `main` (with `on_failure: fail`,
so a failed deploy fails the merge step loudly). The legacy
`post_merge_steps` block in the merge config under `.crew/` is inert for this
repo and is not read. The invocation is host-agnostic — it does not SSH to
any named machine. Instead it assumes `deploy/install.sh` is being run
*on* the deploy host (e.g. by a runner/agent that already has a shell on
that host, or by a scheduled job on the host itself that periodically
re-invokes the installer). All host selection is external to this repo —
supply `CLAGENTIC_TRIAGE_CODE_DIR`, `CLAGENTIC_TRIAGE_INSTALL_DIR` etc. via
the environment the step runs in.

## Logs and health

- Structured log lines: every gate decision and install step is logged to
  stdout as `[clagentic-triage-install] ...` (captured by your automation's
  logs, or visible directly when run interactively).
- Service logs: `journalctl -u clagentic-triage -f` (substitute your
  `CLAGENTIC_TRIAGE_SERVICE_NAME` if overridden).
- Service status: `systemctl status clagentic-triage`.

## Dry run / partial install

- `CLAGENTIC_TRIAGE_SKIP_NPM_CI=1` — skip `npm ci` (e.g. deps pre-vendored).
- `CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1` — skip rendering/enabling/starting the
  systemd unit and the command (and skip service-user provisioning, since no
  unit will reference it); useful to only sync source + deps, or on a host where
  systemd is managed out-of-band.
- `CLAGENTIC_TRIAGE_SKIP_USER_PROVISION=1` — skip creating the service user;
  only preflight-verify it exists (see "Service user provisioning" above).

See `deploy/.env.example` for the complete list of installer env vars.
