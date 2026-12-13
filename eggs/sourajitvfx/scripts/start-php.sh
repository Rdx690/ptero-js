#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"
update_repository_if_requested

if [[ -n ${COMPOSER_PACKAGES:-} ]]; then
    validate_safe_word_list "$COMPOSER_PACKAGES" || die 'COMPOSER_PACKAGES contains unsafe package arguments.'
    read -r -a packages <<< "$COMPOSER_PACKAGES"
    composer require --no-interaction "${packages[@]}"
fi
if [[ -n ${COMPOSER_REMOVE:-} ]]; then
    validate_safe_word_list "$COMPOSER_REMOVE" || die 'COMPOSER_REMOVE contains unsafe package arguments.'
    read -r -a packages <<< "$COMPOSER_REMOVE"
    composer remove --no-interaction "${packages[@]}"
fi
if [[ -f composer.json ]]; then
    log 'Installing Composer dependencies.'
    composer install --no-interaction --prefer-dist --no-progress
fi

command=${APP_STARTUP:-auto}
if [[ "$command" == auto ]]; then
    if [[ -d public ]]; then command='php-server public'; else command='php-server .'; fi
fi
[[ "$command" != *[!A-Za-z0-9_./:@+=,-\ ]* ]] || die 'APP_STARTUP contains unsupported shell characters.'
read -r -a argv <<< "$command"
((${#argv[@]} >= 2)) || die 'APP_STARTUP must be php FILE or php-server DOCROOT.'
case ${argv[0]} in
    php)
        safe_relative_file "${argv[1]}" || die 'PHP entry file must be a safe relative path.'
        [[ -f "$SERVER_DIR/${argv[1]}" ]] || die "PHP entry file not found: ${argv[1]}"
        unset GITHUB_TOKEN
        log "Starting PHP CLI application: ${argv[1]}"
        exec php "${argv[@]:1}"
        ;;
    php-server)
        [[ ${argv[1]} == . ]] || safe_relative_file "${argv[1]}" || die 'PHP document root must be a safe relative path.'
        [[ -d "$SERVER_DIR/${argv[1]}" ]] || die "PHP document root not found: ${argv[1]}"
        [[ ${SERVER_PORT:-} =~ ^[0-9]{1,5}$ ]] || die 'SERVER_PORT is not a valid allocated port.'
        port=$((10#${SERVER_PORT}))
        ((port >= 1 && port <= 65535)) || die 'SERVER_PORT must be between 1 and 65535.'
        unset GITHUB_TOKEN
        log "Starting PHP built-in server on 0.0.0.0:${port}."
        exec php -S "0.0.0.0:${port}" -t "${argv[1]}"
        ;;
    *) die 'Allowed PHP startup forms are php FILE or php-server DOCROOT.' ;;
esac
