#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"

update_repository_if_requested

if [[ -n ${NODE_PACKAGES:-} ]]; then
    validate_safe_word_list "$NODE_PACKAGES" || die 'NODE_PACKAGES contains unsafe characters or invalid package arguments.'
    read -r -a packages <<< "$NODE_PACKAGES"
    [[ -f package.json ]] || npm init -y
    log 'Adding requested npm packages.'
    npm install --save --no-audit --no-fund "${packages[@]}"
fi
if [[ -n ${UNNODE_PACKAGES:-} ]]; then
    validate_safe_word_list "$UNNODE_PACKAGES" || die 'UNNODE_PACKAGES contains unsafe characters or invalid package arguments.'
    read -r -a packages <<< "$UNNODE_PACKAGES"
    [[ -f package.json ]] || die 'Cannot remove packages because package.json is missing.'
    log 'Removing requested npm packages.'
    npm uninstall --no-audit --no-fund "${packages[@]}"
fi

if [[ -f package.json ]]; then
    case ${NPM_INSTALL_MODE:-auto} in
        auto)
            if [[ -f package-lock.json ]]; then
                log 'Installing npm dependencies with npm ci from package-lock.json.'
                npm ci --no-audit --no-fund
            else
                log 'Installing npm dependencies with npm install.'
                npm install --no-audit --no-fund
            fi
            ;;
        ci)
            [[ -f package-lock.json ]] || die 'NPM_INSTALL_MODE=ci requires package-lock.json.'
            npm ci --no-audit --no-fund
            ;;
        install) npm install --no-audit --no-fund ;;
        none) log 'NPM dependency installation is disabled by NPM_INSTALL_MODE=none.' ;;
        *) die 'NPM_INSTALL_MODE must be auto, ci, install, or none.' ;;
    esac
fi

command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then
    if [[ -f package.json ]]; then
        command='npm start'
    else
        command="node ${MAIN_FILE:-index.js}"
    fi
fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters; use a plain command with arguments only.'
read -r -a argv <<< "$command"
((${#argv[@]} > 0)) || die 'APP_STARTUP is empty.'
case ${argv[0]} in
    npm)
        [[ ${argv[1]:-} == start || ${argv[1]:-} == run ]] || die 'Allowed npm startup forms are: npm start or npm run SCRIPT.'
        if [[ ${argv[1]} == run ]]; then
            [[ ${argv[2]:-} =~ ^[A-Za-z0-9:_-]+$ ]] || die 'npm run requires a safe script name.'
        fi
        ;;
    node)
        safe_relative_file "${argv[1]:-${MAIN_FILE:-index.js}}" || die 'Node entry file must be a safe relative path inside the server directory.'
        [[ -f "$SERVER_DIR/${argv[1]:-${MAIN_FILE:-index.js}}" ]] || die "Node entry file not found: ${argv[1]:-${MAIN_FILE:-index.js}}"
        ;;
    *) die 'Allowed APP_STARTUP forms are auto, npm start, npm run SCRIPT, or node FILE [ARGS...].' ;;
esac
if [[ ${argv[0]} == node && -n ${NODE_ARGS:-} ]]; then
    validate_runtime_args "$NODE_ARGS" || die 'NODE_ARGS contains unsupported characters.'
    read -r -a extra_args <<< "$NODE_ARGS"
    argv+=("${extra_args[@]}")
fi
unset GITHUB_TOKEN
log "Starting Node.js with: $command"
exec "${argv[@]}"
