#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"
update_repository_if_requested

if [[ -n ${NODE_PACKAGES:-} ]]; then
    validate_safe_word_list "$NODE_PACKAGES" || die 'NODE_PACKAGES contains unsafe package arguments.'
    read -r -a packages <<< "$NODE_PACKAGES"
    [[ -f package.json ]] || npm init -y
    npm install --save --no-audit --no-fund "${packages[@]}"
fi
if [[ -n ${UNNODE_PACKAGES:-} ]]; then
    validate_safe_word_list "$UNNODE_PACKAGES" || die 'UNNODE_PACKAGES contains unsafe package arguments.'
    read -r -a packages <<< "$UNNODE_PACKAGES"
    [[ -f package.json ]] || die 'Cannot remove packages because package.json is missing.'
    npm uninstall --no-audit --no-fund "${packages[@]}"
fi
if [[ -f package.json ]]; then
    case ${NPM_INSTALL_MODE:-auto} in
        auto) if [[ -f package-lock.json ]]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi ;;
        ci) [[ -f package-lock.json ]] || die 'NPM_INSTALL_MODE=ci requires package-lock.json.'; npm ci --no-audit --no-fund ;;
        install) npm install --no-audit --no-fund ;;
        none) log 'npm dependency installation is disabled.' ;;
        *) die 'NPM_INSTALL_MODE must be auto, ci, install, or none.' ;;
    esac
fi
if [[ ! -x node_modules/.bin/tsx ]]; then
    log 'Installing local TypeScript runner dependencies (tsx and typescript).'
    npm install --no-save --no-audit --no-fund tsx typescript
fi

command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then
    if [[ -f package.json ]] && node -e 'process.exit(require("./package.json").scripts?.start ? 0 : 1)'; then command='npm start'; else command="tsx ${TS_FILE:-src/index.ts}"; fi
fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters.'
read -r -a argv <<< "$command"
((${#argv[@]} >= 2)) || die 'APP_STARTUP must be tsx FILE, npm start, or npm run SCRIPT.'
case ${argv[0]} in
    tsx)
        safe_relative_file "${argv[1]}" || die 'TypeScript entry file must be a safe relative path.'
        [[ -f "$SERVER_DIR/${argv[1]}" ]] || die "TypeScript entry file not found: ${argv[1]}"
        unset GITHUB_TOKEN
        log "Starting TypeScript with: $command"
        exec ./node_modules/.bin/tsx "${argv[@]:1}"
        ;;
    npm)
        [[ ${argv[1]} == start || ${argv[1]} == run ]] || die 'Allowed npm startup forms are npm start or npm run SCRIPT.'
        if [[ ${argv[1]} == run ]]; then [[ ${argv[2]:-} =~ ^[A-Za-z0-9:_-]+$ ]] || die 'npm run requires a safe script name.'; fi
        unset GITHUB_TOKEN
        log "Starting TypeScript project with: $command"
        exec npm "${argv[@]:1}"
        ;;
    *) die 'Allowed APP_STARTUP forms are tsx FILE [ARGS...], npm start, or npm run SCRIPT.' ;;
esac
