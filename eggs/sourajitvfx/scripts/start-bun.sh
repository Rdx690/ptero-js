#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"
update_repository_if_requested

if [[ -n ${BUN_PACKAGES:-} ]]; then
    validate_safe_word_list "$BUN_PACKAGES" || die 'BUN_PACKAGES contains unsafe package arguments.'
    read -r -a packages <<< "$BUN_PACKAGES"
    [[ -f package.json ]] || die 'Create package.json before adding Bun packages.'
    bun add "${packages[@]}"
fi
if [[ -n ${RMBUN_PACKAGES:-} ]]; then
    validate_safe_word_list "$RMBUN_PACKAGES" || die 'RMBUN_PACKAGES contains unsafe package arguments.'
    read -r -a packages <<< "$RMBUN_PACKAGES"
    [[ -f package.json ]] || die 'Cannot remove Bun packages because package.json is missing.'
    bun remove "${packages[@]}"
fi
if [[ -f package.json ]]; then
    case ${BUN_INSTALL_MODE:-auto} in
        auto) bun install --no-progress ;;
        frozen) bun install --frozen-lockfile --no-progress ;;
        none) log 'Bun dependency installation is disabled.' ;;
        *) die 'BUN_INSTALL_MODE must be auto, frozen, or none.' ;;
    esac
fi

command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then
    if [[ -f package.json ]]; then command='bun run start'; else command="bun run ${MAIN_FILE:-index.ts}"; fi
fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters.'
read -r -a argv <<< "$command"
((${#argv[@]} >= 3)) || die 'APP_STARTUP must be bun run SCRIPT or bun run FILE.'
[[ ${argv[0]} == bun && ${argv[1]} == run ]] || die 'Allowed Bun startup form: bun run SCRIPT_OR_FILE [ARGS...].'
safe_relative_file "${argv[2]}" || [[ ${argv[2]} =~ ^[A-Za-z0-9:_-]+$ ]] || die 'Bun task or entry file must be a safe name or relative path.'
unset GITHUB_TOKEN
log "Starting Bun with: $command"
exec "${argv[@]}"
