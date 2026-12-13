#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"
update_repository_if_requested

deno_bin="$HELPER_DIR/deno"
[[ -x "$deno_bin" ]] || die 'Deno runtime is missing. Reinstall this server from the egg or upload the runtime binary.'
command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then
    if [[ -f deno.json || -f deno.jsonc ]]; then command='deno task start'; else command="deno run ${MAIN_FILE:-main.ts}"; fi
fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters.'
read -r -a argv <<< "$command"
((${#argv[@]} >= 3)) || die 'APP_STARTUP must be deno run FILE or deno task TASK.'
[[ ${argv[0]} == deno ]] || die 'Allowed Deno startup forms are deno run FILE or deno task TASK.'
case ${argv[1]} in
    run)
        safe_relative_file "${argv[2]}" || die 'Deno entry file must be a safe relative path.'
        [[ -f "$SERVER_DIR/${argv[2]}" ]] || die "Deno entry file not found: ${argv[2]}"
        ;;
    task) [[ ${argv[2]} =~ ^[A-Za-z0-9:_-]+$ ]] || die 'Deno task name is invalid.' ;;
    *) die 'Allowed Deno startup forms are deno run FILE or deno task TASK.' ;;
esac
if [[ ${argv[1]} == run ]]; then
    read -r -a permissions <<< "${DENO_PERMISSIONS:---allow-net --allow-env}"
    for permission in "${permissions[@]}"; do
        [[ "$permission" =~ ^--allow-(net|env|read|write|run|ffi|sys|import)(=[A-Za-z0-9_./,:*-]+)?$ ]] || die 'DENO_PERMISSIONS accepts only explicit --allow-* flags.'
    done
    unset GITHUB_TOKEN
    log "Starting Deno with restricted permissions and: $command"
    exec "$deno_bin" run "${permissions[@]}" "${argv[@]:2}"
fi
unset GITHUB_TOKEN
log "Starting Deno with: $command"
exec "$deno_bin" task "${argv[@]:2}"
