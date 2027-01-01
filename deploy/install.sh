#!/usr/bin/env bash
# install.sh — idempotent install/update funnel for clagentic-triage (lr-47370c)
#
# Single entry point for both first-time install and every subsequent
# update. Every caller (NAOMI post_merge_steps, a manual operator run, CI)
# routes through this script so the idempotency gate applies everywhere,
# not just one call site. Modeled on lore-archivist's deploy/archivist-update.sh
# + archivist-deploy.sh (see /workspace/lore/repo/deploy/ in the LORE repo),
# adapted for a bare Node systemd service instead of a Docker container.
#
# Gate logic:
#   Compare the installed checkout's HEAD commit (after git sync) against
#   the git ref requested. Equal AND the systemd unit is active -> skip
#   restart. A source delta OR an inactive/missing unit triggers a
#   (re)install: npm ci, render unit + run-wrapper templates, reload
#   systemd, (re)start.
#
# Override:
#   CLAGENTIC_TRIAGE_FORCE_UPDATE=1  — bypass the gate, always reinstall/restart.
#
# Structured log lines written to stdout on every gate decision:
#   [clagentic-triage-install] skip    — already current, reason=...
#   [clagentic-triage-install] install — reason=...
#   [clagentic-triage-install] forced  — CLAGENTIC_TRIAGE_FORCE_UPDATE=1
#
# ALL paths and identifiers below are env-driven with generic defaults — see
# deploy/.env.example. No hostnames, install paths, tokens, org/repo names,
# or usernames are hardcoded in this script; this repo is public (FSL-1.1-MIT).
#
# Location once installed: ${INSTALL_DIR}/deploy/install.sh (shipped via the
# git-sync step below, so the script self-updates on every run after the
# first invocation on a given host).

set -euo pipefail

# ---------------------------------------------------------------------------
# HOME safety guard (lr-f580b9) — headless automation contexts (NAOMI
# post_merge_steps, systemd with no PAM session, minimal CI) invoke this
# script with HOME unset entirely, not just empty. Every subtool that
# resolves a per-user config/cache path under `~` (git's global config,
# npm's cache/config resolution) aborts with "$HOME not set" the moment it
# tries to expand `~` with no HOME in the environment — verified live on
# PR #27's post-merge install, exit 128 from `git config --global`.
#
# Fix the class: guarantee HOME is always set to *something* before any
# subtool runs, so no subtool ever trips on a missing HOME. The value only
# needs to be a writable directory a throwaway HOME can point at — nothing
# reads meaningful state from it, so a deterministic per-run temp directory
# is sufficient and avoids depending on any pre-existing path on the host.
# ---------------------------------------------------------------------------
if [ -z "${HOME:-}" ]; then
    HOME="$(mktemp -d "${TMPDIR:-/tmp}/clagentic-triage-install-home.XXXXXX")"
    export HOME
fi

# ---------------------------------------------------------------------------
# Config — all paths via env or well-known generic defaults; no hardcoded
# operator values (CLAUDE.md rule 11 / task lr-47370c hard constraint).
# ---------------------------------------------------------------------------
INSTALL_DIR="${CLAGENTIC_TRIAGE_INSTALL_DIR:-/opt/clagentic-triage}"
GIT_REMOTE="${CLAGENTIC_TRIAGE_GIT_REMOTE:-https://github.com/clagentic/clagentic-triage}"
GIT_REF="${CLAGENTIC_TRIAGE_GIT_REF:-main}"
SERVICE_NAME="${CLAGENTIC_TRIAGE_SERVICE_NAME:-clagentic-triage}"
RUN_USER="${CLAGENTIC_TRIAGE_RUN_USER:-clagentic-triage}"
RUN_GROUP="${CLAGENTIC_TRIAGE_RUN_GROUP:-clagentic-triage}"
SYSTEMD_UNIT_DIR="${CLAGENTIC_TRIAGE_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
ENV_FILE="${CLAGENTIC_TRIAGE_ENV_FILE:-/etc/clagentic-triage/triage.env}"
NODE_BIN="${CLAGENTIC_TRIAGE_NODE_BIN:-/usr/bin/node}"
BIN_DIR="${CLAGENTIC_TRIAGE_BIN_DIR:-/usr/local/bin}"
# GitHub App private key file path (lr-4f59b5). Rendered into the unit's
# EnvironmentFile-adjacent Environment= line so a fresh install supports
# GitHub App auth via a mounted/deployed key file without a manual ExecStart
# override. Configurable per-host; unset by default (PAT or inline-env PEM
# auth continue to work unchanged if this is not set).
GITHUB_APP_PRIVATE_KEY_FILE="${CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE:-}"
FORCE="${CLAGENTIC_TRIAGE_FORCE_UPDATE:-0}"
SKIP_NPM_CI="${CLAGENTIC_TRIAGE_SKIP_NPM_CI:-0}"
SKIP_SYSTEMD="${CLAGENTIC_TRIAGE_SKIP_SYSTEMD:-0}"
SKIP_USER_PROVISION="${CLAGENTIC_TRIAGE_SKIP_USER_PROVISION:-0}"

RUN_WRAPPER_PATH="${INSTALL_DIR}/deploy/clagentic-triage-run"
UNIT_PATH="${SYSTEMD_UNIT_DIR}/${SERVICE_NAME}.service"

_log() {
    echo "[clagentic-triage-install] $*"
}

# ---------------------------------------------------------------------------
# _provision_run_identity — idempotently ensure RUN_GROUP/RUN_USER exist
# before the rendered unit ever references them as User=/Group=. Without
# this, a fresh host renders a unit pointing at a nonexistent account and
# systemd fails every start with status=217/USER (lr-7de17d).
#
# Skips silently when SKIP_SYSTEMD=1 (no unit is rendered, so there is
# nothing to provision for) or when SKIP_USER_PROVISION=1 (operator manages
# the service account out-of-band and wants install.sh to only verify it).
# On any host where creation is not permitted (non-root, useradd/groupadd
# unavailable), fails loudly with an actionable message instead of writing
# a unit that can never start — never a silent no-op.
#
# Called from Step 3 below (search "_provision_run_identity" in this file)
# strictly before the unit is rendered/enabled/restarted, so install.sh
# never enables a unit whose User= does not resolve. This does not cover
# drift between install runs — an account removed from the host after a
# successful install without a subsequent re-install — which is what the
# rendered unit's own ExecStartPre identity guard and
# StartLimitIntervalSec/StartLimitBurst bounds are for (see
# deploy/clagentic-triage.service.template).
# ---------------------------------------------------------------------------
_provision_run_identity() {
    if [ "${SKIP_USER_PROVISION}" = "1" ]; then
        _log "skipping run-identity provisioning (CLAGENTIC_TRIAGE_SKIP_USER_PROVISION=1)"
        if ! id -u "${RUN_USER}" >/dev/null 2>&1; then
            _log "FATAL: RUN_USER=${RUN_USER} does not exist and provisioning was skipped."
            _log "Create it before running install.sh, e.g.:"
            _log "  useradd --system --no-create-home --shell /usr/sbin/nologin ${RUN_USER}"
            _log "or set CLAGENTIC_TRIAGE_RUN_USER to an existing service account."
            exit 1
        fi
        return 0
    fi

    if ! getent group "${RUN_GROUP}" >/dev/null 2>&1; then
        if command -v groupadd >/dev/null 2>&1; then
            _log "creating group ${RUN_GROUP} (system group)"
            groupadd --system "${RUN_GROUP}"
        else
            _log "FATAL: group ${RUN_GROUP} does not exist and 'groupadd' is not available."
            _log "Create it manually, e.g.: groupadd --system ${RUN_GROUP}"
            _log "or set CLAGENTIC_TRIAGE_RUN_GROUP to an existing group."
            exit 1
        fi
    fi

    if ! id -u "${RUN_USER}" >/dev/null 2>&1; then
        if command -v useradd >/dev/null 2>&1; then
            _log "creating system user ${RUN_USER} (group=${RUN_GROUP}, no home, nologin shell)"
            if ! useradd --system --no-create-home --shell /usr/sbin/nologin \
                --gid "${RUN_GROUP}" "${RUN_USER}"; then
                _log "FATAL: 'useradd' failed for RUN_USER=${RUN_USER}."
                _log "This usually means install.sh is not running as root/sudo."
                _log "Create the user manually, e.g.:"
                _log "  useradd --system --no-create-home --shell /usr/sbin/nologin --gid ${RUN_GROUP} ${RUN_USER}"
                _log "or set CLAGENTIC_TRIAGE_RUN_USER to an existing service account."
                exit 1
            fi
        else
            _log "FATAL: user ${RUN_USER} does not exist and 'useradd' is not available."
            _log "Create it manually or set CLAGENTIC_TRIAGE_RUN_USER=<existing-user>."
            exit 1
        fi
    fi

    _log "run identity verified: user=${RUN_USER} group=${RUN_GROUP}"
}

# _sed_escape_replacement — escape a value for safe use as a sed `s#...#X#`
# replacement (X = this function's output). sed's replacement text treats
# '&' (whole match), backslash (escape introducer, e.g. '\1'), and the
# delimiter itself ('#', used throughout this script's sed invocations) as
# special — an unescaped occurrence of any of these in a substituted value
# (e.g. an install path or env-driven config value containing one of these
# characters) corrupts the render instead of being inserted literally.
# Escape backslash first so the escaping backslashes just-added for '&'/'#'
# are not themselves re-escaped.
_sed_escape_replacement() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/&/\\\&/g' -e 's/#/\\#/g'
}

# ---------------------------------------------------------------------------
# _install_command — put `clagentic-triage` in BIN_DIR (DD-022). The command is
# run as root, so it is written by this (installing) user beside the target and
# renamed over it: a symbolic link there is replaced, never written through. A
# file there without the mark of ours is left alone and the install goes on.
# ---------------------------------------------------------------------------
_COMMAND_MARK="# clagentic-triage:command"

_install_command() {
    local _tmpl="${INSTALL_DIR}/deploy/clagentic-triage-command.template"
    local _target="${BIN_DIR}/clagentic-triage"
    if [ ! -f "${_tmpl}" ]; then
        _log "no command template in this checkout; no command installed"
        return 0
    fi
    if [ ! -L "${_target}" ] && [ -e "${_target}" ] \
        && ! { [ -f "${_target}" ] && grep -qxF -- "${_COMMAND_MARK}" "${_target}"; }; then
        _log "leaving ${_target} alone: it is not a command of clagentic-triage; no command installed"
        return 0
    fi

    local _name _value _tmp
    local -a _edits=()
    for _name in INSTALL_DIR RUN_USER RUN_GROUP NODE_BIN ENV_FILE GITHUB_APP_PRIVATE_KEY_FILE; do
        # %q: each value lands in a script that root runs.
        printf -v _value '%q' "${!_name}"
        _edits+=(-e "s#@@${_name}@@#$(_sed_escape_replacement "${_value}")#g")
    done

    _log "installing command ${_target}"
    mkdir -p "${BIN_DIR}"
    _tmp="$(mktemp "${BIN_DIR}/.clagentic-triage.XXXXXX")"
    sed "${_edits[@]}" "${_tmpl}" > "${_tmp}"
    chmod 0755 "${_tmp}"
    mv -fT "${_tmp}" "${_target}"
}

# ---------------------------------------------------------------------------
# Shell-level mutex — prevent concurrent install/update runs racing on the
# same host (e.g. two NAOMI post-merge invocations overlapping).
# ---------------------------------------------------------------------------
_LOCK_FILE="${TMPDIR:-/tmp}/clagentic-triage-install.lock"
exec 9>"${_LOCK_FILE}"
if ! flock -n 9; then
    _log "skip — another install/update already running (lock held by $(cat "${_LOCK_FILE}" 2>/dev/null || echo unknown))"
    exit 0
fi
echo $$ > "${_LOCK_FILE}"

# ---------------------------------------------------------------------------
# Step 1 — git sync (clone on first run, fetch+checkout thereafter). Always
# idempotent regardless of prior state.
#
# Cross-owner safe.directory (lr-d2644c, hardened stateless in lr-f580b9):
# install.sh hands INSTALL_DIR's ownership to RUN_USER at the end of every
# install run (see the chown below), but the invoking user for a given run
# (e.g. NAOMI's post-merge automation, or a manual operator run) may be
# root or a different account. Git >= 2.35.2 refuses to operate on a repo
# owned by a different user ("detected dubious ownership") unless that path
# is explicitly trusted via `safe.directory`.
#
# The original fix registered safe.directory in the invoking user's global
# gitconfig (`git config --global --add`), which requires a writable HOME —
# exactly what a headless automation context (NAOMI post_merge_steps, no
# PAM session, no interactive login) does not reliably have, causing
# "fatal: $HOME not set" (verified live on PR #27's post-merge install,
# exit 128). Replaced with the stateless per-invocation form: every git
# command that touches INSTALL_DIR passes `-c safe.directory="${INSTALL_DIR}"`
# on its own command line. This trusts the path for that one invocation
# only — no global config file is read or written, so there is no HOME
# dependency and no membership-guard/dedup logic needed at all.
# ---------------------------------------------------------------------------
_git() {
    git -c safe.directory="${INSTALL_DIR}" "$@"
}

if [ ! -d "${INSTALL_DIR}/.git" ]; then
    _log "no checkout found at ${INSTALL_DIR}; cloning ${GIT_REMOTE}"
    mkdir -p "$(dirname "${INSTALL_DIR}")"
    _git clone "${GIT_REMOTE}" "${INSTALL_DIR}"
fi

_log "syncing git: ${INSTALL_DIR} (ref=${GIT_REF})"
_git -C "${INSTALL_DIR}" fetch origin "${GIT_REF}"
# reset --hard tolerates a dirty working tree (e.g. files staged in for
# bootstrapping). Safe because this is a pure deploy checkout — no
# intentional local work lives here.
_git -C "${INSTALL_DIR}" checkout "${GIT_REF}"
_git -C "${INSTALL_DIR}" reset --hard "origin/${GIT_REF}"

REPO_SHA="$(_git -C "${INSTALL_DIR}" rev-parse HEAD)"
_log "repo HEAD: ${REPO_SHA}"

# ---------------------------------------------------------------------------
# Step 2 — Force override
# ---------------------------------------------------------------------------
if [ "${FORCE}" = "1" ]; then
    _log "forced — CLAGENTIC_TRIAGE_FORCE_UPDATE=1; bypassing gate"
    _do_install=1
else
    _do_install=0

    INSTALLED_SHA=""
    _installed_sha_file="${INSTALL_DIR}/.installed-sha"
    if [ -f "${_installed_sha_file}" ]; then
        INSTALLED_SHA="$(cat "${_installed_sha_file}")"
    fi
    _log "installed source_commit: ${INSTALLED_SHA:-<none>}"

    _unit_active=0
    if [ "${SKIP_SYSTEMD}" != "1" ] && systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
        _unit_active=1
    fi
    _log "unit active: ${_unit_active}"

    if [ -z "${INSTALLED_SHA}" ]; then
        _log "install — no prior install marker"
        _do_install=1
    elif [ "${INSTALLED_SHA}" != "${REPO_SHA}" ]; then
        _log "install — source delta: ${INSTALLED_SHA} -> ${REPO_SHA}"
        _do_install=1
    elif [ "${SKIP_SYSTEMD}" != "1" ] && [ "${_unit_active}" = "0" ]; then
        _log "install — source unchanged but unit not active; reinstalling"
        _do_install=1
    else
        _log "skip — source unchanged (${REPO_SHA}), unit active"
        exit 0
    fi
fi

# ---------------------------------------------------------------------------
# Step 3 — Install path: run-identity, deps, template rendering, systemd
# (re)load+restart
# ---------------------------------------------------------------------------
GETENT_BIN=""
if [ "${SKIP_SYSTEMD}" = "1" ]; then
    _log "skipping run-identity provisioning (CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1; no unit will be rendered)"
else
    _provision_run_identity

    # getent's absolute path, resolved at render time rather than hardcoded
    # in the unit template: ExecStartPre= requires an absolute path since it
    # does not consult PATH, but that path is not guaranteed to be
    # /usr/bin/getent on every distro. Same command -v resolution
    # _provision_run_identity already relies on for useradd/groupadd; fails
    # loudly if getent is not found rather than rendering an ExecStartPre
    # line that can never succeed.
    #
    # Gated on SKIP_SYSTEMD (not run unconditionally at config time): a
    # SKIP_SYSTEMD=1 host renders no unit at all, so requiring getent to be
    # on PATH there is a spurious hard dependency — e.g. a dry-run or a host
    # where systemd is managed out-of-band and getent genuinely isn't
    # installed. GETENT_BIN stays "" in that case; _render_template's sed
    # still runs (for the run-wrapper template, which never uses this
    # placeholder) with an empty substitution that is simply never used.
    GETENT_BIN="$(command -v getent || true)"
    if [ -z "${GETENT_BIN}" ]; then
        echo "[clagentic-triage-install] FATAL: 'getent' is not available on PATH." >&2
        echo "[clagentic-triage-install] The rendered unit's ExecStartPre identity guard requires it." >&2
        exit 1
    fi
    # ExecStartPre= in the unit template requires an absolute path (it does
    # not consult PATH at all), so a relative resolution from `command -v`
    # (e.g. a PATH entry like "." or a shell-function/alias substitute is
    # never expected here, but a non-absolute PATH entry is a real
    # misconfiguration systemd would silently fail on) must be caught here
    # at render time, not left to surface as an opaque unit-start failure
    # later.
    case "${GETENT_BIN}" in
        /*) ;;
        *)
            echo "[clagentic-triage-install] FATAL: resolved getent path '${GETENT_BIN}' is not absolute." >&2
            echo "[clagentic-triage-install] Check for a non-absolute PATH entry ahead of the real getent binary." >&2
            exit 1
            ;;
    esac

    # Before the checkout is handed to the service user below, so the template
    # is read while git sync has just written it.
    _install_command
fi

if [ "${SKIP_NPM_CI}" = "1" ]; then
    _log "skipping npm ci (CLAGENTIC_TRIAGE_SKIP_NPM_CI=1)"
else
    _log "installing dependencies (npm ci --omit=dev)..."
    # npm resolves its cache directory under $HOME/.npm by default. The
    # HOME guard above ensures HOME is always set, but that value is a
    # throwaway per-run temp dir — pin npm's cache explicitly rather than
    # relying on HOME's incidental value, so cache location stays
    # deterministic and doesn't shift with whatever HOME happens to be.
    NPM_CACHE_DIR="${CLAGENTIC_TRIAGE_NPM_CACHE_DIR:-${INSTALL_DIR}/.npm-cache}"
    (cd "${INSTALL_DIR}" && npm_config_cache="${NPM_CACHE_DIR}" npm ci --omit=dev)
fi

if [ "${SKIP_SYSTEMD}" != "1" ]; then
    # WorkingDirectory in the rendered unit is INSTALL_DIR, and the service
    # writes runtime state there (e.g. .triage/*.jsonl, cwd-relative — see
    # src/queue.js, src/task_index.js). Hand ownership to the service
    # identity (after git sync + npm ci, both done as the installer's own
    # user/root, so root-owned node_modules are re-owned too) so it can
    # read its own checkout and write its own state without relaxing
    # systemd's ProtectHome/ProtectSystem hardening.
    _log "setting ownership of ${INSTALL_DIR} to ${RUN_USER}:${RUN_GROUP}"
    chown -R "${RUN_USER}:${RUN_GROUP}" "${INSTALL_DIR}"
fi

# Rendered as a full "Environment=..." line only when
# CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE is set on the installer host;
# otherwise the placeholder line is deleted outright (not just left blank) so
# an unset value never ships a dangling Environment= line pointing at an
# empty path.
_github_app_key_file_env_line=""
if [ -n "${GITHUB_APP_PRIVATE_KEY_FILE}" ]; then
    _github_app_key_file_env_line="Environment=CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE=${GITHUB_APP_PRIVATE_KEY_FILE}"
fi

_render_template() {
    # $1 = template path, $2 = output path
    local _tmpl="$1"
    local _out="$2"
    _log "rendering $(basename "${_tmpl}") -> ${_out}"
    mkdir -p "$(dirname "${_out}")"
    # Second stage: when no key-file path is configured, delete the
    # placeholder line outright rather than substituting an empty value
    # (which would leave a dangling blank line in the unit); otherwise
    # substitute the resolved Environment= line.
    local _key_file_stage
    if [ -n "${_github_app_key_file_env_line}" ]; then
        _key_file_stage="s#@@GITHUB_APP_PRIVATE_KEY_FILE_ENV_LINE@@#$(_sed_escape_replacement "${_github_app_key_file_env_line}")#g"
    else
        _key_file_stage="/@@GITHUB_APP_PRIVATE_KEY_FILE_ENV_LINE@@/d"
    fi
    sed \
        -e "s#@@INSTALL_DIR@@#$(_sed_escape_replacement "${INSTALL_DIR}")#g" \
        -e "s#@@RUN_USER@@#$(_sed_escape_replacement "${RUN_USER}")#g" \
        -e "s#@@RUN_GROUP@@#$(_sed_escape_replacement "${RUN_GROUP}")#g" \
        -e "s#@@ENV_FILE@@#$(_sed_escape_replacement "${ENV_FILE}")#g" \
        -e "s#@@RUN_WRAPPER_PATH@@#$(_sed_escape_replacement "${RUN_WRAPPER_PATH}")#g" \
        -e "s#@@NODE_BIN@@#$(_sed_escape_replacement "${NODE_BIN}")#g" \
        -e "s#@@GETENT_BIN@@#$(_sed_escape_replacement "${GETENT_BIN}")#g" \
        -e "${_key_file_stage}" \
        "${_tmpl}" > "${_out}"
}

_render_template "${INSTALL_DIR}/deploy/clagentic-triage-run.template" "${RUN_WRAPPER_PATH}"
chmod +x "${RUN_WRAPPER_PATH}"
if [ "${SKIP_SYSTEMD}" != "1" ]; then
    # Rendered after the bulk chown above, so re-own this one file too —
    # otherwise it is left root-owned even though the rest of INSTALL_DIR
    # belongs to RUN_USER:RUN_GROUP.
    chown "${RUN_USER}:${RUN_GROUP}" "${RUN_WRAPPER_PATH}"
fi

if [ "${SKIP_SYSTEMD}" = "1" ]; then
    _log "skipping systemd unit install (CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1)"
else
    _render_template "${INSTALL_DIR}/deploy/clagentic-triage.service.template" "${UNIT_PATH}"

    _log "reloading systemd daemon..."
    systemctl daemon-reload

    # Clear any tripped StartLimitBurst (see the unit template's [Unit]
    # section) before enable/restart. Without this, once a persistent
    # failure (e.g. the removed-RUN_USER incident this bound exists to
    # catch) exhausts the burst budget and lands the unit in `failed`, a
    # later install.sh run — even after the host is repaired — has its
    # `systemctl restart` refused with "start request repeated too
    # quickly", because the trip is sticky until reset-failed clears it.
    #
    # Gated on LoadState, not `systemctl is-failed`: is-failed only reports
    # true for a unit currently sitting in `failed` state, but systemd's
    # start-rate counter (the thing StartLimitBurst actually tracks) is
    # attached to the unit for as long as it stays LOADED — including while
    # it is `active` or mid-Restart=-driven retry, not only once it has
    # fully landed in `failed`. Gating on is-failed alone misses that
    # window: a unit that is still active/restarting when this install runs
    # can trip its OWN start-rate counter on the very next restart this
    # install triggers, with nothing here to clear it first. LoadState
    # covers every case reset-failed can legitimately act on. A unit that
    # is not loaded (fresh host — daemon-reload just above does not eagerly
    # load it) has nothing to reset, so reset-failed is skipped only then.
    # When the unit IS loaded, reset-failed always has a real target, so a
    # non-zero exit there is a genuine problem (e.g. systemd/dbus
    # unreachable) and must fail the install loudly with its stderr
    # visible, not be swallowed.
    _load_state="$(systemctl show -p LoadState --value "${SERVICE_NAME}" 2>/dev/null || true)"
    if [ "${_load_state}" = "loaded" ]; then
        _log "clearing any tripped start-limit state for ${SERVICE_NAME}..."
        systemctl reset-failed "${SERVICE_NAME}"
    else
        _log "${SERVICE_NAME} is not loaded (LoadState=${_load_state:-<none>}); skipping reset-failed"
    fi

    _log "enabling ${SERVICE_NAME}..."
    systemctl enable "${SERVICE_NAME}"

    _log "restarting ${SERVICE_NAME}..."
    systemctl restart "${SERVICE_NAME}"

    _log "waiting for ${SERVICE_NAME} to report active..."
    _elapsed=0
    _active=0
    while [ "${_elapsed}" -lt 30 ]; do
        if systemctl is-active --quiet "${SERVICE_NAME}"; then
            _active=1
            break
        fi
        sleep 2
        _elapsed=$(( _elapsed + 2 ))
    done

    if [ "${_active}" = "1" ]; then
        _log "active after ${_elapsed}s"
    else
        _log "WARNING: ${SERVICE_NAME} did not report active within 30s -- check: journalctl -u ${SERVICE_NAME}"
    fi
fi

echo "${REPO_SHA}" > "${INSTALL_DIR}/.installed-sha"
_log "install complete — source_commit=${REPO_SHA}"
