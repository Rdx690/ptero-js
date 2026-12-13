#!/usr/bin/env bash
source /home/container/.sourajitvfx/common.sh
cd "$SERVER_DIR"
update_repository_if_requested

jar_file=${JAR_FILE:-server.jar}
safe_relative_file "$jar_file" || die 'JAR_FILE must be a safe relative path.'
[[ -f "$jar_file" ]] || die "JAR file not found: $jar_file"
validate_java_words() {
    local value=${1:-} word
    local -a parts=()
    [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || return 1
    read -r -a parts <<< "$value"
    for word in "${parts[@]}"; do [[ "$word" =~ ^[-A-Za-z0-9_./:@+=,]+$ ]] || return 1; done
}
validate_java_words "${JVM_FLAGS:-}" || die 'JVM_FLAGS contains unsupported characters.'
validate_java_words "${JAVA_ARGS:-}" || die 'JAVA_ARGS contains unsupported characters.'
read -r -a jvm_flags <<< "${JVM_FLAGS:-}"
read -r -a java_args <<< "${JAVA_ARGS:-}"
unset GITHUB_TOKEN
log "Starting Java application from $jar_file."
exec java "${jvm_flags[@]}" -jar "$jar_file" "${java_args[@]}"
