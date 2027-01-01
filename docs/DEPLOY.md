# clagentic:triage — Install & Update as a systemd service

This document covers running clagentic:triage as a long-lived `watch` process
under systemd. For quick local runs or a single one-shot `run` invocation you
don't need any of this — see the [README Quickstart](../README.md#quickstart).

The install process lives in `deploy/` and is a single idempotent script:
running it the first time installs the service; running it again updates in
place, skipping work when the target source revision is already installed
and the service is healthy. There is no separate "install" vs "update"
command — `deploy/install.sh` is both.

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
   you'll usually override `CLAGENTIC_TRIAGE_INSTALL_DIR` and
   `CLAGENTIC_TRIAGE_GIT_REMOTE`/`CLAGENTIC_TRIAGE_GIT_REF` if not using the
   defaults.
3. Run the installer (needs root or sudo for `/etc/systemd/system`, the
   default `/opt` install dir, and to create the service user — see below):
   ```
   curl -fsSL https://raw.githubusercontent.com/clagentic/clagentic-triage/main/deploy/install.sh | sudo -E bash
   ```
   or, from a local clone:
   ```
   sudo -E bash deploy/install.sh
   ```

Every git command install.sh runs against `CLAGENTIC_TRIAGE_INSTALL_DIR`
passes `-c safe.directory=<dir>` on its own command line before touching the
checkout. This matters because install.sh hands ownership of the checkout to
`CLAGENTIC_TRIAGE_RUN_USER` at the end of every run, but a later run may be
invoked by a different account (root, or an automation user) — without this,
git >= 2.35.2 refuses to operate on the checkout with "detected dubious
ownership". The trust is scoped to that single invocation only — install.sh
never reads or writes a global gitconfig, so this works identically whether
`HOME` is set, unset, or points anywhere at all, and it never widens trust
for any other account or any other invocation on the host.

`HOME` itself is guaranteed to be set before any subtool runs: if the
invoking environment doesn't have `HOME` at all (the shape of NAOMI's
post_merge automation — no PAM session, no interactive login), install.sh
sets it to a throwaway per-run temp directory before doing anything else.
Nothing meaningful is read from or written to that path — it exists purely
so no subtool (e.g. anything resolving a `~`-relative path) can abort on a
missing `HOME`. `npm ci`'s own cache location is pinned explicitly via
`npm_config_cache` (default `${CLAGENTIC_TRIAGE_INSTALL_DIR}/.npm-cache`,
override with `CLAGENTIC_TRIAGE_NPM_CACHE_DIR`) rather than left to resolve
against whatever `HOME` happens to be, so cache location stays deterministic
across runs.

The first run clones the repo to `CLAGENTIC_TRIAGE_INSTALL_DIR`, idempotently
creates the `CLAGENTIC_TRIAGE_RUN_USER`/`CLAGENTIC_TRIAGE_RUN_GROUP` system
account if it does not already exist (`useradd --system --no-create-home
--shell /usr/sbin/nologin`), runs `npm ci --omit=dev`, hands ownership of
`CLAGENTIC_TRIAGE_INSTALL_DIR` to that account, renders the unit and
run-wrapper templates, and enables + starts the `clagentic-triage` systemd
unit (service name configurable via `CLAGENTIC_TRIAGE_SERVICE_NAME`).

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

After provisioning (or verifying) the account, install.sh runs `chown -R
${RUN_USER}:${RUN_GROUP}` on `CLAGENTIC_TRIAGE_INSTALL_DIR` so the service
can read its own checkout and write its own runtime state (e.g.
`.triage/*.jsonl` and `.triage/lifecycle-state.json`, written relative to the
unit's `WorkingDirectory`) without relaxing the unit's
`ProtectHome`/`ProtectSystem` hardening.

## Update

Run the same script again:

```
sudo -E bash /opt/clagentic-triage/deploy/install.sh
```

(adjust the path if `CLAGENTIC_TRIAGE_INSTALL_DIR` was overridden). The
installer is self-shipping — because it syncs the git checkout before doing
anything else, `deploy/install.sh` in the checkout is itself always the
latest version from the target ref before the idempotency gate runs.

The gate compares the checkout's HEAD commit against a marker file
(`.installed-sha`) written by the previous successful install, and checks
whether the systemd unit is currently active. It skips all work (no restart)
when the source is unchanged and the unit is healthy; otherwise it
reinstalls dependencies, re-renders templates, and restarts the unit.

Set `CLAGENTIC_TRIAGE_FORCE_UPDATE=1` to bypass the gate and force a
reinstall/restart regardless of state (e.g. to pick up an env file change
that doesn't move HEAD).

## The command on the path

The installer renders `clagentic-triage` into `CLAGENTIC_TRIAGE_BIN_DIR` (default
`/usr/local/bin`). It changes to the install directory and runs the installed CLI as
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
  install directory.
- The file belongs to the installing user and is replaced on each install. A file there
  that is not this command is left alone, with a line in the log.
- No command is installed with `CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1`.
- The installer that installs it is the one you run: run the copy in the checkout being
  installed. A run that skips because the installed revision is current installs nothing;
  `CLAGENTIC_TRIAGE_FORCE_UPDATE=1` reinstalls.

## Manual CLI operations

Where the command on the path is installed, use it. The rest of this section is for
hosts without it.

The service gets its environment from the unit's `EnvironmentFile=`. A
one-off `clagentic-triage review`, `approve`, `override` or `reject` run from a
shell does not, so anything defined only in that file (for example
`CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE`) is missing and `approve` fails
to authenticate. Pass the same file with `--env-file`, from the install
directory and as the service user so the queue (`.triage/pending.jsonl`, relative
to the working directory) and the key file resolve exactly as they do for the
service:

```
cd "${CLAGENTIC_TRIAGE_INSTALL_DIR}"
sudo -u "${CLAGENTIC_TRIAGE_RUN_USER}" node src/cli.js approve <id> --env-file "${CLAGENTIC_TRIAGE_ENV_FILE}"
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
`post_merge_steps` block in `.crew/naomi.yaml` is inert for this repo and is
not read. The invocation is host-agnostic — it does not SSH to
any named machine. Instead it assumes `deploy/install.sh` is being run
*on* the deploy host (e.g. by a runner/agent that already has a shell on
that host, or by a scheduled job on the host itself that periodically
re-invokes the installer). All host selection is external to this repo —
supply `CLAGENTIC_TRIAGE_INSTALL_DIR` etc. via the environment the step
runs in.

## Logs and health

- Structured log lines: every gate decision and install step is logged to
  stdout as `[clagentic-triage-install] ...` (captured by NAOMI / your CI
  logs, or visible directly when run interactively).
- Service logs: `journalctl -u clagentic-triage -f` (substitute your
  `CLAGENTIC_TRIAGE_SERVICE_NAME` if overridden).
- Service status: `systemctl status clagentic-triage`.

## Dry run / partial install

- `CLAGENTIC_TRIAGE_SKIP_NPM_CI=1` — skip `npm ci` (e.g. deps pre-vendored).
- `CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1` — skip rendering/enabling/starting the
  systemd unit (and skip service-user provisioning, since no unit will
  reference it); useful to only sync source + deps, or on a host where
  systemd is managed out-of-band.
- `CLAGENTIC_TRIAGE_SKIP_USER_PROVISION=1` — skip creating the service user;
  only preflight-verify it exists (see "Service user provisioning" above).

See `deploy/.env.example` for the complete list of installer env vars.
