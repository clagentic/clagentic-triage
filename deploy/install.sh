#!/usr/bin/env bash
# install.sh — idempotent install/update funnel for clagentic-triage
#
# Single entry point for both first-time install and every subsequent
# update. Every caller (a deploy step, a manual run, CI) routes through this
# script so the idempotency gate applies everywhere, not just one call site.
#
# Two folders with two owners:
#   CODE_DIR     the git checkout, node_modules, the npm cache, the record of
#                the installed commit and the run wrapper. Belongs to the
#                installing user.
#   INSTALL_DIR  the service's data: its working directory, the config file,
#                the queue and .triage/. Belongs to the service's user. No git
#                command runs there and no file in it is read or executed. The
#                last step removes the program files an earlier version of this
#                script left there, as the service's user.
#
# Gate logic:
#   Compare the installed checkout's HEAD commit (after git sync) against
#   the git ref requested. Equal AND the run wrapper, the unit and the command
#   are what this run would write AND the unit is active -> skip restart.
#   Otherwise (re)install: npm ci, render the three, reload systemd, (re)start.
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
# Location once installed: ${CODE_DIR}/deploy/install.sh. The git sync below
# updates that copy, so a change to this script takes effect from the next run.

set -euo pipefail

# Whatever the caller's umask, the service's user must be able to read what
# this run writes, and must not be able to write it.
umask 022

# ---------------------------------------------------------------------------
# HOME safety guard — headless automation contexts (a deploy step, systemd
# with no PAM session, minimal CI) invoke this script with HOME unset
# entirely, not just empty. Every subtool that resolves a per-user
# config/cache path under `~` (git, npm) aborts the moment it tries to expand
# `~` with no HOME in the environment.
#
# Guarantee HOME is always set to *something* before any subtool runs. Nothing
# meaningful is read from it, so a per-run temp directory is sufficient.
# ---------------------------------------------------------------------------
if [ -z "${HOME:-}" ]; then
    HOME="$(mktemp -d "${TMPDIR:-/tmp}/clagentic-triage-install-home.XXXXXX")"
    export HOME
fi

# ---------------------------------------------------------------------------
# Config — all paths via env or well-known generic defaults; no hardcoded
# operator values.
# ---------------------------------------------------------------------------
INSTALL_DIR="${CLAGENTIC_TRIAGE_INSTALL_DIR:-/opt/clagentic-triage}"
# In its physical form: src/cli.js runs its main function only when it was
# started by its own real path.
CODE_DIR="$(realpath -m -- "${CLAGENTIC_TRIAGE_CODE_DIR:-/usr/local/lib/clagentic-triage}")"
GIT_REMOTE="${CLAGENTIC_TRIAGE_GIT_REMOTE:-https://github.com/clagentic/clagentic-triage}"
GIT_REF="${CLAGENTIC_TRIAGE_GIT_REF:-main}"
SERVICE_NAME="${CLAGENTIC_TRIAGE_SERVICE_NAME:-clagentic-triage}"
RUN_USER="${CLAGENTIC_TRIAGE_RUN_USER:-clagentic-triage}"
RUN_GROUP="${CLAGENTIC_TRIAGE_RUN_GROUP:-clagentic-triage}"
SYSTEMD_UNIT_DIR="${CLAGENTIC_TRIAGE_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
ENV_FILE="${CLAGENTIC_TRIAGE_ENV_FILE:-/etc/clagentic-triage/triage.env}"
NODE_BIN="${CLAGENTIC_TRIAGE_NODE_BIN:-/usr/bin/node}"
BIN_DIR="${CLAGENTIC_TRIAGE_BIN_DIR:-/usr/local/bin}"
# GitHub App private key file path. Rendered into the unit's
# EnvironmentFile-adjacent Environment= line so a fresh install supports
# GitHub App auth via a mounted/deployed key file without a manual ExecStart
# override. Configurable per-host; unset by default (PAT or inline-env PEM
# auth continue to work unchanged if this is not set).
GITHUB_APP_PRIVATE_KEY_FILE="${CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY_FILE:-}"
FORCE="${CLAGENTIC_TRIAGE_FORCE_UPDATE:-0}"
SKIP_NPM_CI="${CLAGENTIC_TRIAGE_SKIP_NPM_CI:-0}"
SKIP_SYSTEMD="${CLAGENTIC_TRIAGE_SKIP_SYSTEMD:-0}"
SKIP_USER_PROVISION="${CLAGENTIC_TRIAGE_SKIP_USER_PROVISION:-0}"

RUN_WRAPPER_PATH="${CODE_DIR}/deploy/clagentic-triage-run"
UNIT_PATH="${SYSTEMD_UNIT_DIR}/${SERVICE_NAME}.service"
COMMAND_PATH="${BIN_DIR}/clagentic-triage"

_log() {
    echo "[clagentic-triage-install] $*"
}

# ---------------------------------------------------------------------------
# _provision_run_identity — idempotently ensure RUN_GROUP/RUN_USER exist
# before the rendered unit ever references them as User=/Group=. Without
# this, a fresh host renders a unit pointing at a nonexistent account and
# systemd fails every start with status=217/USER.
#
# Skips silently when SKIP_SYSTEMD=1 (no unit is rendered, so there is
# nothing to provision for) or when SKIP_USER_PROVISION=1 (operator manages
# the service account out-of-band and wants install.sh to only verify it).
# On any host where creation is not permitted (non-root, useradd/groupadd
# unavailable), fails loudly with an actionable message instead of writing
# a unit that can never start — never a silent no-op.
#
# Called from Step 3 below strictly before the unit is rendered, enabled or
# restarted. An account removed from the host after a successful install makes
# systemd refuse the start (status 217/USER or 216/GROUP), bounded by the
# unit's StartLimitIntervalSec/StartLimitBurst.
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

# A value as one quoted word of a unit's ExecStart=.
_unit_word() {
    printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g')"
}
# _render_shell_template — render a template that is a shell script. Written
# beside the target and renamed over it, so a symbolic link there is replaced,
# never written through, and a failed render leaves the old file in place.
_render_shell_template() {
    # $1 = template path, $2 = output path
    local _tmpl="$1"
    local _out="$2"
    local _name _value _tmp
    local -a _edits=()
    for _name in INSTALL_DIR CODE_DIR RUN_USER RUN_GROUP NODE_BIN ENV_FILE GITHUB_APP_PRIVATE_KEY_FILE; do
        # %q: each value lands in a script that is run.
        printf -v _value '%q' "${!_name}"
        _edits+=(-e "s#@@${_name}@@#$(_sed_escape_replacement "${_value}")#g")
    done

    _log "rendering $(basename "${_tmpl}") -> ${_out}"
    mkdir -p "$(dirname "${_out}")"
    _tmp="$(mktemp "$(dirname "${_out}")/.clagentic-triage.XXXXXX")"
    sed "${_edits[@]}" "${_tmpl}" > "${_tmp}"
    chmod 0755 "${_tmp}"
    mv -fT "${_tmp}" "${_out}"
}

# ---------------------------------------------------------------------------
# _render_command — render `clagentic-triage` for BIN_DIR (DD-022). A file there
# without the mark of ours is left alone: nothing is rendered and the install
# goes on.
# ---------------------------------------------------------------------------
_COMMAND_MARK="# clagentic-triage:command"

_render_command() {
    # $1 = output path
    local _tmpl="${CODE_DIR}/deploy/clagentic-triage-command.template"
    if [ ! -f "${_tmpl}" ]; then
        _log "no command template in this checkout; no command installed"
        return 0
    fi
    if [ ! -L "${COMMAND_PATH}" ] && [ -e "${COMMAND_PATH}" ] \
        && ! { [ -f "${COMMAND_PATH}" ] && grep -qxF -- "${_COMMAND_MARK}" "${COMMAND_PATH}"; }; then
        _log "leaving ${COMMAND_PATH} alone: it is not a command of clagentic-triage; no command installed"
        return 0
    fi

    _render_shell_template "${_tmpl}" "$1"
}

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
        -e "s#@@RUN_WRAPPER_PATH@@#$(_sed_escape_replacement "$(_unit_word "${RUN_WRAPPER_PATH}")")#g" \
        -e "s#@@NODE_BIN@@#$(_sed_escape_replacement "${NODE_BIN}")#g" \
        -e "${_key_file_stage}" \
        "${_tmpl}" > "${_out}"
}

# ---------------------------------------------------------------------------
# _render_files — everything the installer writes from a template, for the
# install and for the check of what is installed alike. Without systemd only
# the wrapper is written.
# ---------------------------------------------------------------------------
_render_files() {
    # $1 = wrapper path, $2 = unit path, $3 = command path
    _render_shell_template "${CODE_DIR}/deploy/clagentic-triage-run.template" "$1"
    if [ "${SKIP_SYSTEMD}" != "1" ]; then
        _render_template "${CODE_DIR}/deploy/clagentic-triage.service.template" "$2"
        _render_command "$3"
    fi
}

# Set _STALE to the first installed file that is missing or not what this run
# would write, else to nothing. A command that would not be written does not
# count; a symbolic link where the installer puts a file of its own does.
_find_stale_file() {
    local _dir _new _installed
    _STALE=""
    _dir="$(mktemp -d "${TMPDIR:-/tmp}/clagentic-triage-check.XXXXXX")"
    trap 'rm -rf -- "${_dir}"' EXIT
    _render_files "${_dir}/wrapper" "${_dir}/unit" "${_dir}/command" >/dev/null
    for _new in wrapper unit command; do
        case "${_new}" in
            wrapper) _installed="${RUN_WRAPPER_PATH}" ;;
            unit) _installed="${UNIT_PATH}" ;;
            command) _installed="${COMMAND_PATH}" ;;
        esac
        [ -e "${_dir}/${_new}" ] || continue
        if { [ "${_new}" != "unit" ] && [ -L "${_installed}" ]; } \
            || ! cmp -s -- "${_dir}/${_new}" "${_installed}"; then
            _STALE="${_installed}"
            break
        fi
    done
    rm -rf -- "${_dir}"
    trap - EXIT
}

# ---------------------------------------------------------------------------
# _check_code_dir — the code folder belongs to the installing user. It and the
# data folder are apart: neither is the other nor lies in it. Neither it nor a
# folder above it may belong to the service's user or be writable by that user,
# its group or everybody. One exception: a folder with the sticky bit further
# up is fine when the next folder below it on the path exists already (and, by
# the check of that folder, does not belong to the service's user). The folder
# that directly holds the code folder and the lock file has no exception.
# Checked before anything is changed.
# ---------------------------------------------------------------------------
_reject_code_dir() {
    _log "FATAL: cannot use the code folder ${CODE_DIR}: $1. Set CLAGENTIC_TRIAGE_CODE_DIR to another folder."
    exit 1
}

_check_code_dir() {
    local _data _uid _gids _dir _below _stat _owner _group _mode _sticky_above

    _data="$(realpath -m -- "${INSTALL_DIR}")"
    case "${CODE_DIR%/}/" in
        "${_data%/}/"*) _reject_code_dir "it is the data folder ${INSTALL_DIR} or lies in it" ;;
    esac
    case "${_data%/}/" in
        "${CODE_DIR%/}/"*) _reject_code_dir "the data folder ${INSTALL_DIR} lies in it" ;;
    esac

    # Both are empty for an account that is not made yet.
    _uid="$(id -u "${RUN_USER}" 2>/dev/null || true)"
    _gids=" $( { getent group "${RUN_GROUP}" | cut -d: -f3; id -G "${RUN_USER}"; } 2>/dev/null | tr '\n' ' ' || true) "

    _dir="${CODE_DIR}"
    _below=""
    while :; do
        if [ -e "${_dir}" ]; then
            _stat="$(stat -c '%u %g %a' -- "${_dir}")"
            read -r _owner _group _mode <<< "${_stat}"
            if [ "${_owner}" = "${_uid}" ]; then
                _reject_code_dir "${_dir} belongs to the service's user ${RUN_USER}"
            fi
            _sticky_above=0
            if (( 8#${_mode} & 01000 )) && [ -n "${_below}" ] \
                && [ "${_below}" != "${CODE_DIR}" ] && [ -e "${_below}" ]; then
                _sticky_above=1
            fi
            if [ "${_sticky_above}" = "0" ]; then
                if (( 8#${_mode} & 2 )) \
                    || { (( 8#${_mode} & 020 )) && [[ "${_gids}" == *" ${_group} "* ]]; }; then
                    _reject_code_dir "${_dir} is writable by the service's user or its group"
                fi
            fi
        fi
        [ "${_dir}" = "/" ] && break
        _below="${_dir}"
        _dir="$(dirname "${_dir}")"
    done
}

_check_code_dir

# ---------------------------------------------------------------------------
# The program files an earlier version left in the data folder. A program file
# is a path the history of the code folder's checkout holds, or one of the names
# that version made itself. Data stays. Anything else, at any depth, and
# nothing is removed.
#
# _sort_and_remove_old_files runs as the service's user: $1 = data folder,
# standard input = the paths of the history, NUL separated. Names are only ever
# handed on as arguments or through a pipe, and a link is never followed.
# ---------------------------------------------------------------------------
_sort_and_remove_old_files() {
    local -A _known=()
    local -a _remove=() _unknown=()
    local _kind _path _top _is_program

    while IFS= read -r -d '' _path; do
        [ -n "${_path}" ] || continue
        _known["file:${_path}"]=1
        while [[ "${_path}" == */* ]]; do
            _path="${_path%/*}"
            _known["folder:${_path}"]=1
        done
    done

    cd -- "$1" || return 1
    while IFS= read -r -d '' _kind && IFS= read -r -d '' _path; do
        _path="${_path#./}"
        _top="${_path%%/*}"
        # Data is decided first: a name that is data stays, whatever the
        # history holds.
        case "${_top}" in
            .triage | triage.config.json | *.pem | *.jsonl | *.jsonl.lock) continue ;;
        esac
        [[ "${_top}" =~ \.jsonl\.[0-9]+\.[0-9a-f]{8}\.tmp$ ]] && continue

        _is_program=""
        case "${_path}" in
            .git | .installed-sha | .npm-cache | node_modules) _is_program=1 ;;
            deploy/clagentic-triage-run) [[ "${_kind}" == [fl] ]] && _is_program=1 ;;
            *)
                case "${_kind}" in
                    f) _is_program="${_known["file:${_path}"]:-}" ;;
                    d) _is_program="${_known["folder:${_path}"]:-}" ;;
                    l) _is_program="${_known["file:${_path}"]:-}${_known["folder:${_path}"]:-}" ;;
                esac
                ;;
        esac
        if [ -z "${_is_program}" ]; then
            _unknown+=("${_path}")
        elif [ "${_path}" = "${_top}" ]; then
            _remove+=("./${_path}")
        fi
    done < <(find . -mindepth 1 \
        \( -path ./.git -o -path ./.npm-cache -o -path ./node_modules -o -path ./.triage \) \
        -prune -printf '%y\0%p\0' -o -printf '%y\0%p\0')
    # A folder that could not be looked into may hold anything.
    if ! wait "$!"; then
        _log "could not look through all of $1; no old program file is removed"
        return 1
    fi

    if [ "${#_unknown[@]}" -gt 0 ]; then
        _log "the program files in $1 are unused, but none is removed: these are neither program files nor data:"
        for _path in "${_unknown[@]:0:10}"; do
            _log "  $(printf '%q' "${_path}")"
        done
        [ "${#_unknown[@]}" -le 10 ] || _log "  and $(( ${#_unknown[@]} - 10 )) more"
        _log "move them elsewhere and run the installer with CLAGENTIC_TRIAGE_FORCE_UPDATE=1, or delete the program files by hand (see docs/DEPLOY.md)"
        return 0
    fi

    _log "removing the unused program files of an earlier version from $1"
    local -a _first=()
    for _path in "${_remove[@]}"; do
        _log "removing $(printf '%q' "${_path#./}")"
        case "${_path}" in
            ./.git | ./.installed-sha) ;;
            *) _first+=("${_path}") ;;
        esac
    done
    # .git and .installed-sha go last: while both are there, the next install
    # comes back here.
    rm -rf --one-file-system -- "${_first[@]}" \
        && rm -rf --one-file-system -- ./.git \
        && rm -f -- ./.installed-sha \
        || return 1
    _log "old program files removed"
}

# Only an earlier version left both .git and .installed-sha in the data folder.
# Never fails the install.
_remove_old_program_files() {
    local _history

    [ -d "${INSTALL_DIR}/.git" ] && [ ! -L "${INSTALL_DIR}/.git" ] \
        && [ -f "${INSTALL_DIR}/.installed-sha" ] && [ ! -L "${INSTALL_DIR}/.installed-sha" ] \
        || return 0

    _history="$(mktemp "${TMPDIR:-/tmp}/clagentic-triage-history.XXXXXX")"
    if ! git -C "${CODE_DIR}" log -m --no-renames --name-only --pretty=format: -z HEAD > "${_history}"; then
        _log "cannot read the history of ${CODE_DIR}; no old program file is removed"
    elif ! setpriv "--reuid=${RUN_USER}" "--regid=${RUN_GROUP}" --init-groups -- \
        env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C \
        bash --norc --noprofile -c "$(declare -f _log _sort_and_remove_old_files); _sort_and_remove_old_files \"\$1\"" \
        bash "${INSTALL_DIR}" < "${_history}"; then
        _log "the removal of the old program files in ${INSTALL_DIR} is not complete; the next install tries again"
    fi
    rm -f -- "${_history}"
}

# ---------------------------------------------------------------------------
# Shell-level mutex — prevent concurrent install/update runs racing on the
# same host (e.g. another install or update).
# ---------------------------------------------------------------------------
_LOCK_FILE="${CODE_DIR}.lock"
mkdir -p "$(dirname "${CODE_DIR}")"
exec 9>>"${_LOCK_FILE}"
if ! flock -n 9; then
    _log "skip — another install/update already running (lock held by $(cat "${_LOCK_FILE}" 2>/dev/null || echo unknown))"
    exit 0
fi
echo $$ > "${_LOCK_FILE}"

# ---------------------------------------------------------------------------
# Step 1 — git sync (clone on first run, fetch+checkout thereafter). Always
# idempotent regardless of prior state. A first clone is made beside the
# target and renamed, so a failed clone leaves no half-made checkout.
# ---------------------------------------------------------------------------
if [ ! -d "${CODE_DIR}/.git" ]; then
    _log "no checkout found at ${CODE_DIR}; cloning ${GIT_REMOTE}"
    _clone_dir="$(mktemp -d "${CODE_DIR}.clone.XXXXXX")"
    trap 'rm -rf -- "${_clone_dir}"' EXIT
    git clone "${GIT_REMOTE}" "${_clone_dir}"
    chmod 0755 "${_clone_dir}"
    mv -T "${_clone_dir}" "${CODE_DIR}"
    trap - EXIT
fi

_log "syncing git: ${CODE_DIR} (ref=${GIT_REF})"
git -C "${CODE_DIR}" fetch origin "${GIT_REF}"
# reset --hard tolerates a dirty working tree (e.g. files staged in for
# bootstrapping). Safe because this is a pure deploy checkout — no
# intentional local work lives here.
git -C "${CODE_DIR}" checkout "${GIT_REF}"
git -C "${CODE_DIR}" reset --hard "origin/${GIT_REF}"

REPO_SHA="$(git -C "${CODE_DIR}" rev-parse HEAD)"
_log "repo HEAD: ${REPO_SHA}"

_installed_sha_file="${CODE_DIR}/.installed-sha"

# ---------------------------------------------------------------------------
# Step 2 — Force override
# ---------------------------------------------------------------------------
if [ "${FORCE}" = "1" ]; then
    _log "forced — CLAGENTIC_TRIAGE_FORCE_UPDATE=1; bypassing gate"
    _do_install=1
else
    _do_install=0

    INSTALLED_SHA=""
    if [ -f "${_installed_sha_file}" ]; then
        INSTALLED_SHA="$(cat "${_installed_sha_file}")"
    fi
    _log "installed source_commit: ${INSTALLED_SHA:-<none>}"

    _unit_active=0
    if [ "${SKIP_SYSTEMD}" != "1" ] && systemctl is-active --quiet "${SERVICE_NAME}" 2>/dev/null; then
        _unit_active=1
    fi
    _log "unit active: ${_unit_active}"

    if [ "${INSTALLED_SHA}" = "${REPO_SHA}" ]; then
        _find_stale_file
    fi

    if [ -z "${INSTALLED_SHA}" ]; then
        _log "install — no prior install marker"
        _do_install=1
    elif [ "${INSTALLED_SHA}" != "${REPO_SHA}" ]; then
        _log "install — source delta: ${INSTALLED_SHA} -> ${REPO_SHA}"
        _do_install=1
    elif [ -n "${_STALE}" ]; then
        _log "install — ${_STALE} is not what this install would write"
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
if [ "${SKIP_SYSTEMD}" = "1" ]; then
    _log "skipping run-identity provisioning (CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1; no unit will be rendered)"
else
    _provision_run_identity
fi

# Without its record a run that fails from here on is repeated by the next one.
rm -f -- "${_installed_sha_file}"

if [ "${SKIP_NPM_CI}" = "1" ]; then
    _log "skipping npm ci (CLAGENTIC_TRIAGE_SKIP_NPM_CI=1)"
else
    _log "installing dependencies (npm ci --omit=dev)..."
    # npm resolves its cache directory under $HOME/.npm by default. The
    # HOME guard above ensures HOME is always set, but that value is a
    # throwaway per-run temp dir — pin npm's cache explicitly rather than
    # relying on HOME's incidental value, so cache location stays
    # deterministic and doesn't shift with whatever HOME happens to be.
    NPM_CACHE_DIR="${CLAGENTIC_TRIAGE_NPM_CACHE_DIR:-${CODE_DIR}/.npm-cache}"
    (cd "${CODE_DIR}" && npm_config_cache="${NPM_CACHE_DIR}" npm ci --omit=dev)
fi

# The data folder. Only the folder itself is handed to the service's user;
# nothing inside it changes its owner.
if [ ! -d "${INSTALL_DIR}" ]; then
    _log "creating data folder ${INSTALL_DIR}"
    mkdir -p "${INSTALL_DIR}"
fi
if [ "${SKIP_SYSTEMD}" != "1" ]; then
    # -h, and no trailing slash: a link here is never followed.
    chown -h "${RUN_USER}:${RUN_GROUP}" "${INSTALL_DIR%"${INSTALL_DIR##*[!/]}"}"
fi
_render_files "${RUN_WRAPPER_PATH}" "${UNIT_PATH}" "${COMMAND_PATH}"

if [ "${SKIP_SYSTEMD}" = "1" ]; then
    _log "skipping systemd unit install (CLAGENTIC_TRIAGE_SKIP_SYSTEMD=1)"
else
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

echo "${REPO_SHA}" > "${_installed_sha_file}"
_log "install complete — source_commit=${REPO_SHA}"

# ---------------------------------------------------------------------------
# Step 4 — only once the service is seen active on the program in the code
# folder.
# ---------------------------------------------------------------------------
if [ "${SKIP_SYSTEMD}" != "1" ] && [ "${_active}" = "1" ]; then
    _remove_old_program_files
fi
