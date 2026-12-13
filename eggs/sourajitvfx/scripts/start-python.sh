#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"

update_repository_if_requested

requirements=${REQUIREMENTS_FILE:-requirements.txt}
safe_relative_file "$requirements" || die 'REQUIREMENTS_FILE must be a safe relative path inside the server directory.'
venv="$SERVER_DIR/.python-venv"
if [[ ! -x "$venv/bin/python" ]]; then
    log 'Creating the per-server Python virtual environment.'
    python3 -m venv "$venv"
fi
python_bin="$venv/bin/python"
if [[ -n ${PY_PACKAGES:-} ]]; then
    validate_safe_word_list "$PY_PACKAGES" || die 'PY_PACKAGES contains unsafe characters or invalid package arguments.'
    read -r -a packages <<< "$PY_PACKAGES"
    log 'Installing requested pip packages into this server virtual environment.'
    "$python_bin" -m pip install "${packages[@]}"
fi
if [[ -n ${UNPY_PACKAGES:-} ]]; then
    validate_safe_word_list "$UNPY_PACKAGES" || die 'UNPY_PACKAGES contains unsafe characters or invalid package arguments.'
    read -r -a packages <<< "$UNPY_PACKAGES"
    log 'Removing requested pip packages from this server virtual environment.'
    "$python_bin" -m pip uninstall -y "${packages[@]}"
fi
if [[ -f "$requirements" ]]; then
    log "Installing dependencies from $requirements."
    "$python_bin" -m pip install -r "$requirements"
fi

command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then command="python ${PY_FILE:-main.py}"; fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters; use a plain command with arguments only.'
read -r -a argv <<< "$command"
((${#argv[@]} >= 2)) || die 'APP_STARTUP must be python FILE or python3 FILE.'
case ${argv[0]} in
    python|python3) ;;
    *) die 'Allowed Python startup forms are python FILE [ARGS...] or python3 FILE [ARGS...].' ;;
esac
safe_relative_file "${argv[1]}" || die 'Python entry file must be a safe relative path inside the server directory.'
[[ -f "$SERVER_DIR/${argv[1]}" ]] || die "Python entry file not found: ${argv[1]}"
export VIRTUAL_ENV="$venv"
export PATH="$venv/bin:$PATH"
unset GITHUB_TOKEN
log "Starting Python with: $command"
exec "$python_bin" "${argv[@]:1}"
