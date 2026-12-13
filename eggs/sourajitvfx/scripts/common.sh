#!/usr/bin/env bash
set -Eeuo pipefail

SERVER_DIR=/home/container
HELPER_DIR="$SERVER_DIR/.sourajitvfx"

log() { printf '[SOURAJITVFX] %s\n' "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

safe_relative_file() {
    local value=${1:-}
    [[ -n "$value" && "$value" != /* && "$value" != *$'\n'* && "$value" != *$'\r'* ]] || return 1
    [[ ! "$value" =~ (^|/)\.\.?(/|$) ]] || return 1
    [[ "$value" =~ ^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$ ]]
}

normalize_github_url() {
    local value=${GIT_ADDRESS:-}
    [[ -n "$value" ]] || die 'GIT_ADDRESS is empty.'
    [[ "$value" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(\.git)?$ ]] || die 'GIT_ADDRESS must be an HTTPS GitHub URL in https://github.com/OWNER/REPOSITORY form. Credentials and other hosts are not accepted.'
    value=${value%.git}
    printf '%s.git' "$value"
}

git_with_optional_token() {
    local askpass_file='' result=0
    if [[ -n ${GITHUB_TOKEN:-} ]]; then
        askpass_file=$(mktemp /tmp/sourajitvfx-git-askpass.XXXXXX)
        cat >"$askpass_file" <<'ASKPASS'
#!/bin/sh
case "$1" in
  *Username*) printf '%s\n' 'x-access-token' ;;
  *Password*) printf '%s\n' "$GITHUB_TOKEN" ;;
  *) exit 1 ;;
esac
ASKPASS
        chmod 700 "$askpass_file"
        GIT_ASKPASS="$askpass_file" GIT_TERMINAL_PROMPT=0 git -c credential.helper= "$@" || result=$?
        rm -f -- "$askpass_file"
    else
        GIT_TERMINAL_PROMPT=0 git -c credential.helper= "$@" || result=$?
    fi
    return "$result"
}

update_repository_if_requested() {
    [[ ${USER_UPLOAD:-0} == 1 ]] && { log 'Manual upload mode is enabled; Git updates are disabled.'; return 0; }
    [[ ${AUTO_UPDATE:-0} == 1 ]] || return 0
    [[ -d "$SERVER_DIR/.git" ]] || die 'AUTO_UPDATE is enabled, but this server directory is not a Git checkout.'
    local expected actual
    expected=$(normalize_github_url)
    actual=$(git -C "$SERVER_DIR" remote get-url origin 2>/dev/null || true)
    [[ "$actual" == "$expected" ]] || die 'Git origin does not match GIT_ADDRESS; refusing to update a different repository.'
    log 'Pulling the selected branch with fast-forward-only updates.'
    if [[ -n ${BRANCH:-} ]]; then
        git check-ref-format --branch "$BRANCH" >/dev/null || die 'BRANCH is not a valid Git branch name.'
        git_with_optional_token -C "$SERVER_DIR" pull --ff-only origin "$BRANCH"
    else
        git_with_optional_token -C "$SERVER_DIR" pull --ff-only
    fi
}

validate_safe_word_list() {
    local value=${1:-} item
    local -a words=()
    [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || return 1
    read -r -a words <<< "$value"
    for item in "${words[@]}"; do
        [[ -n "$item" && "$item" != -* && "$item" =~ ^[A-Za-z0-9@._/+,:=^~*-]+$ ]] || return 1
    done
}

validate_runtime_args() {
    local value=${1:-} item
    local -a words=()
    [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || return 1
    read -r -a words <<< "$value"
    for item in "${words[@]}"; do
        [[ "$item" =~ ^[-A-Za-z0-9_./:@+=,]+$ ]] || return 1
    done
}
