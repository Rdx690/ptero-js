#!/usr/bin/env python3
"""Generate SOURAJITVFX PTDL_v2 eggs from the reviewed launcher scripts."""
from __future__ import annotations
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SCRIPT_DIR = ROOT / "scripts"
OUT_DIR = ROOT / "json"
AUTHOR = "sourajitvfx@example.invalid"
INSTALLER = "ghcr.io/pterodactyl/installers:debian_bookworm"


def variable(name: str, description: str, env: str, default: str = "", rules: str = "nullable|string", *, hidden: bool = False, editable: bool = True) -> dict:
    return {
        "name": name,
        "description": description,
        "env_variable": env,
        "default_value": default,
        "user_viewable": not hidden,
        "user_editable": editable,
        "rules": rules,
        "field_type": "text",
    }


def common_variables() -> list[dict]:
    return [
        variable("GitHub repository URL", "HTTPS URL in https://github.com/OWNER/REPOSITORY form. Credentials in URLs are rejected.", "GIT_ADDRESS"),
        variable("Git branch", "Optional branch name. Blank uses the repository default branch.", "BRANCH"),
        variable("GitHub read token", "Optional fine-grained, read-only token for private GitHub repositories. Hidden in the normal server variables display; never put it in GIT_ADDRESS.", "GITHUB_TOKEN", hidden=True),
        variable("Manual upload mode", "1 skips repository cloning and automatic Git updates; upload files through SFTP or the file manager.", "USER_UPLOAD", "0", "required|boolean"),
        variable("Automatic Git updates", "1 runs a fast-forward-only pull on startup when the remote matches GIT_ADDRESS. Disabled in manual upload mode.", "AUTO_UPDATE", "0", "required|boolean"),
        variable("Assigned server port", "Pterodactyl primary allocation. Bind network services to 0.0.0.0 and this port.", "SERVER_PORT", "{{server.build.default.port}}", "required|integer", editable=False),
        variable("Port alias", "Convenience alias for frameworks that read PORT.", "PORT", "{{server.build.default.port}}", "required|integer"),
        variable("Timezone", "Timezone name such as UTC or Asia/Kolkata.", "TZ", "UTC"),
        variable("Bot token", "Optional application secret. Keep access limited and rotate it if exposed.", "BOT_TOKEN", hidden=True),
        variable("API key", "Optional application secret. Keep access limited and rotate it if exposed.", "API_KEY", hidden=True),
        variable("Database URL", "Optional application secret. Keep access limited and rotate it if exposed.", "DATABASE_URL", hidden=True),
    ]


def git_clone_block() -> str:
    return r'''SERVER_DIR=/mnt/server
HELPER_DIR="$SERVER_DIR/.sourajitvfx"
log() { printf '[SOURAJITVFX install] %s\n' "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }
normalize_url() {
    local value=${GIT_ADDRESS:-}
    [[ -n "$value" ]] || die 'GIT_ADDRESS is empty.'
    [[ "$value" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(\.git)?$ ]] || die 'GIT_ADDRESS must be an HTTPS GitHub URL in https://github.com/OWNER/REPOSITORY form. Userinfo and other hosts are rejected.'
    value=${value%.git}
    printf '%s.git' "$value"
}
clone_with_token() {
    local askpass_file result=0
    if [[ -n ${GITHUB_TOKEN:-} ]]; then
        askpass_file=$(mktemp /tmp/sourajitvfx-askpass.XXXXXX)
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

mkdir -p "$SERVER_DIR"
[[ ! -e "$HELPER_DIR" ]] || die 'The reserved .sourajitvfx directory already exists. No files were changed; inspect and back up the server data before retrying.'
if [[ ${USER_UPLOAD:-0} != 1 && -n ${GIT_ADDRESS:-} ]]; then
    expected=$(normalize_url)
    if [[ -d "$SERVER_DIR/.git" ]]; then
        actual=$(git -C "$SERVER_DIR" remote get-url origin 2>/dev/null || true)
        [[ "$actual" == "$expected" ]] || die 'Existing Git remote does not match GIT_ADDRESS. Refusing to replace or change server files.'
        log 'Existing matching Git checkout found; leaving its files unchanged.'
    else
        existing=$(find "$SERVER_DIR" -mindepth 1 -maxdepth 1 -print -quit)
        [[ -z "$existing" ]] || die 'Server directory is not empty. Set USER_UPLOAD=1 to preserve uploaded files, or back up and clear the directory yourself before cloning.'
        if [[ -n ${BRANCH:-} ]]; then
            git check-ref-format --branch "$BRANCH" >/dev/null || die 'BRANCH is not a valid Git branch name.'
            log "Cloning the requested branch from $expected."
            clone_with_token clone --depth 1 --single-branch --branch "$BRANCH" -- "$expected" "$SERVER_DIR"
        else
            log "Cloning the repository default branch from $expected."
            clone_with_token clone --depth 1 -- "$expected" "$SERVER_DIR"
        fi
    fi
else
    log 'Git clone skipped. Use USER_UPLOAD=1 for manual uploads or set GIT_ADDRESS to clone an empty server directory.'
fi

mkdir -m 755 "$HELPER_DIR"
cat >"$HELPER_DIR/common.sh" <<'SOURAJITVFX_COMMON'
@@COMMON_SCRIPT@@
SOURAJITVFX_COMMON
cat >"$HELPER_DIR/start.sh" <<'SOURAJITVFX_START'
@@START_SCRIPT@@
SOURAJITVFX_START
chmod 644 "$HELPER_DIR/common.sh" "$HELPER_DIR/start.sh"
'''


def install_script(runtime: str) -> str:
    script = "#!/usr/bin/env bash\nset -Eeuo pipefail\n" + git_clone_block()
    common = (SCRIPT_DIR / "common.sh").read_text().rstrip()
    starter = (SCRIPT_DIR / f"start-{runtime}.sh").read_text().rstrip()
    script = script.replace("@@COMMON_SCRIPT@@", common).replace("@@START_SCRIPT@@", starter)
    if runtime == "deno":
        script += r'''
case ${DENO_VERSION:-latest} in
    latest) release_url='https://github.com/denoland/deno/releases/latest/download' ;;
    *[!0-9.]*|'') die 'DENO_VERSION must be latest or a numeric release such as 2.9.9.' ;;
    *) release_url="https://github.com/denoland/deno/releases/download/v${DENO_VERSION}" ;;
esac
case $(uname -m) in
    x86_64|amd64) deno_arch=x86_64 ;;
    aarch64|arm64) deno_arch=aarch64 ;;
    *) die "Unsupported Deno architecture: $(uname -m)" ;;
esac
asset="deno-${deno_arch}-unknown-linux-gnu.zip"
tmp_dir=$(mktemp -d /tmp/sourajitvfx-deno.XXXXXX)
trap 'rm -rf -- "$tmp_dir"' EXIT
curl -fsSL "$release_url/$asset" -o "$tmp_dir/$asset"
curl -fsSL "$release_url/$asset.sha256sum" -o "$tmp_dir/checksum"
expected=$(awk '{print $1}' "$tmp_dir/checksum")
actual=$(sha256sum "$tmp_dir/$asset" | awk '{print $1}')
[[ -n "$expected" && "$expected" == "$actual" ]] || die 'Deno archive checksum verification failed.'
unzip -p "$tmp_dir/$asset" deno > "$HELPER_DIR/deno"
chmod 755 "$HELPER_DIR/deno"
log "Installed verified Deno ${DENO_VERSION:-latest} runtime for $(uname -m)."
'''
    return script


def make_egg(*, name: str, description: str, runtime_script: str, images: dict[str, str], variables: list[dict], stop: str = "^C", done: str = "[SOURAJITVFX] Starting") -> dict:
    return {
        "_comment": "Generated by eggs/sourajitvfx/build_eggs.py. Import into a dedicated user-managed Nest.",
        "meta": {"version": "PTDL_v2", "update_url": None},
        "exported_at": "2026-12-13T19:00:00+00:00",
        "name": name,
        "author": AUTHOR,
        "description": description,
        "features": [],
        "docker_images": images,
        "file_denylist": [],
        "startup": "bash /home/container/.sourajitvfx/start.sh",
        "config": {
            "files": "{}",
            "startup": json.dumps({"done": [done]}),
            "logs": "{}",
            "stop": stop,
        },
        "scripts": {
            "installation": {
                "script": install_script(runtime_script),
                "container": INSTALLER,
                "entrypoint": "bash",
            }
        },
        "variables": variables,
    }


def build() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    node_vars = common_variables() + [
        variable("Main JavaScript file", "Entry file used by APP_STARTUP=auto when package.json has no start script. Use auto to detect index.js, main.js, app.js, bot.js, server.js, or src/index.js; otherwise enter a relative path.", "MAIN_FILE", "auto", "required|string"),
        variable("Application startup", "auto, npm start, npm run SCRIPT, or node FILE [ARGS...]. No shell chains or arbitrary executables.", "APP_STARTUP", "auto", "required|string"),
        variable("Node arguments", "Optional plain arguments appended to direct node FILE startup.", "NODE_ARGS"),
        variable("npm install mode", "auto uses npm ci with package-lock.json, otherwise npm install; also supports ci, install, and none.", "NPM_INSTALL_MODE", "auto", "required|string"),
        variable("Additional npm packages", "Space-separated package specs to add to package.json.", "NODE_PACKAGES"),
        variable("Remove npm packages", "Space-separated package names to remove from package.json.", "UNNODE_PACKAGES"),
        variable("Node environment", "Application environment label.", "NODE_ENV", "production"),
    ]
    node_images = {f"Node.js {v}": f"ghcr.io/pterodactyl/yolks:{tag}" for v, tag in [("18", "nodejs_18_debian"), ("20", "nodejs_20_debian"), ("22", "nodejs_22"), ("24", "nodejs_24")]}
    py_vars = common_variables() + [
        variable("Python entry file", "Use auto to detect main.py, bot.py, app.py, run.py, or index.py; otherwise enter a relative path such as src/bot.py.", "PY_FILE", "auto", "required|string"),
        variable("Application startup", "auto runs PY_FILE; custom forms are python FILE [ARGS...] or python3 FILE [ARGS...].", "APP_STARTUP", "auto", "required|string"),
        variable("Requirements file", "Optional relative path to a pip requirements file. If it does not exist, installation is skipped. Leave blank to disable this step; use PY_PACKAGES for explicit packages.", "REQUIREMENTS_FILE", "requirements.txt", "nullable|string"),
        variable("Additional pip packages", "Space-separated pip package specs.", "PY_PACKAGES"),
        variable("Remove pip packages", "Space-separated pip package names to uninstall from this server's venv.", "UNPY_PACKAGES"),
    ]
    py_images = {f"Python {v}": f"ghcr.io/pterodactyl/yolks:{tag}" for v, tag in [("3.10", "python_3.10_debian"), ("3.11", "python_3.11_debian"), ("3.12", "python_3.12"), ("3.13", "python_3.13")]}
    bun_vars = common_variables() + [
        variable("Main Bun file", "Safe relative path used by APP_STARTUP=auto without package.json.", "MAIN_FILE", "index.ts", "required|string"),
        variable("Application startup", "auto, bun run SCRIPT_OR_FILE [ARGS...].", "APP_STARTUP", "auto", "required|string"),
        variable("Bun install mode", "auto, frozen, or none.", "BUN_INSTALL_MODE", "auto", "required|string"),
        variable("Additional Bun packages", "Space-separated packages to add.", "BUN_PACKAGES"),
        variable("Remove Bun packages", "Space-separated packages to remove.", "RMBUN_PACKAGES"),
    ]
    deno_vars = common_variables() + [
        variable("Main Deno file", "Safe relative path to the entry file.", "MAIN_FILE", "main.ts", "required|string"),
        variable("Application startup", "auto, deno run FILE, or deno task TASK.", "APP_STARTUP", "auto", "required|string"),
        variable("Deno version", "latest or a numeric stable release such as 2.9.9.", "DENO_VERSION", "latest", "required|string"),
        variable("Deno permissions", "Space-separated, explicit --allow-* permissions. Defaults to network and environment access only.", "DENO_PERMISSIONS", "--allow-net --allow-env", "nullable|string"),
    ]
    ts_vars = common_variables() + [
        variable("Main TypeScript file", "Safe relative path to the TypeScript entry file.", "TS_FILE", "src/index.ts", "required|string"),
        variable("Application startup", "auto, tsx FILE [ARGS...], npm start, or npm run SCRIPT.", "APP_STARTUP", "auto", "required|string"),
        variable("npm install mode", "auto uses npm ci with a lock file; also supports ci, install, and none.", "NPM_INSTALL_MODE", "auto", "required|string"),
        variable("Additional npm packages", "Space-separated package specs to add.", "NODE_PACKAGES"),
        variable("Remove npm packages", "Space-separated package names to remove.", "UNNODE_PACKAGES"),
        variable("Node environment", "Application environment label.", "NODE_ENV", "production"),
    ]
    java_vars = common_variables() + [
        variable("JAR file", "Safe relative path to a prebuilt application JAR.", "JAR_FILE", "server.jar", "required|string"),
        variable("JVM flags", "Space-separated JVM arguments such as -Xms256M -Xmx1024M.", "JVM_FLAGS"),
        variable("Application arguments", "Space-separated arguments passed after -jar JAR_FILE.", "JAVA_ARGS"),
    ]
    php_vars = common_variables() + [
        variable("PHP startup", "auto runs the PHP built-in web server; custom forms are php FILE or php-server DOCROOT.", "APP_STARTUP", "auto", "required|string"),
        variable("Composer packages", "Space-separated Composer package specs to require.", "COMPOSER_PACKAGES"),
        variable("Remove Composer packages", "Space-separated Composer package names to remove.", "COMPOSER_REMOVE"),
    ]
    php_vars[5]["user_editable"] = False

    eggs = [
        ("nodejs-generic.json", make_egg(name="SOURAJITVFX Node.js Generic", description="Generic Node.js hosting with verified Node 18/20/22/24 yolks, safe GitHub clone/update, manual-upload mode, npm ci/install, package add/remove, and validated startup commands.", runtime_script="node", images=node_images, variables=node_vars)),
        ("python-generic.json", make_egg(name="SOURAJITVFX Python Generic", description="Generic Python hosting with verified Python 3.10/3.11/3.12/3.13 yolks, safe GitHub clone/update, manual-upload mode, per-server virtualenv, requirements and pip add/remove support.", runtime_script="python", images=py_images, variables=py_vars)),
        ("bun-generic.json", make_egg(name="SOURAJITVFX Bun Generic", description="Generic Bun application hosting with maintained Bun stable/canary yolks, safe Git deployment, manual upload, package management and validated startup.", runtime_script="bun", images={"Bun stable": "ghcr.io/pterodactyl/yolks:bun_latest", "Bun canary": "ghcr.io/pterodactyl/yolks:bun_canary"}, variables=bun_vars)),
        ("deno-generic.json", make_egg(name="SOURAJITVFX Deno Generic", description="Generic Deno application hosting on the maintained Debian Bookworm yolk. The install script fetches the selected official Deno release for AMD64 or ARM64 and verifies its SHA-256 checksum.", runtime_script="deno", images={"Pterodactyl Debian Bookworm with server-local Deno runtime": "ghcr.io/pterodactyl/yolks:debian_bookworm"}, variables=deno_vars)),
        ("typescript-generic.json", make_egg(name="SOURAJITVFX TypeScript Generic", description="TypeScript application egg using the verified Node.js 24 yolk and a local tsx/typescript runner; package scripts and direct TypeScript entry files are supported.", runtime_script="typescript", images={"Node.js 24 (TypeScript via tsx)": "ghcr.io/pterodactyl/yolks:nodejs_24"}, variables=ts_vars)),
        ("java-generic.json", make_egg(name="SOURAJITVFX Java Generic JAR", description="Generic Java application egg for prebuilt JAR files, using maintained Java 8/11/17/21 Pterodactyl yolks. Source builds with Maven/Gradle are not included.", runtime_script="java", images={f"Java {v}": f"ghcr.io/pterodactyl/yolks:java_{v}" for v in ["8", "11", "17", "21"]}, variables=java_vars)),
        ("php-generic.json", make_egg(name="SOURAJITVFX PHP Generic", description="Generic PHP egg using the custom local runtime image built from images/php/Dockerfile. Build the image on every Wings node before creating PHP servers.", runtime_script="php", images={"Local custom PHP 8.3 CLI image (build first on every node)": "sourajitvfx-php:8.3"}, variables=php_vars)),
    ]
    for filename, egg in eggs:
        (OUT_DIR / filename).write_text(json.dumps(egg, indent=2, ensure_ascii=False) + "\n")
        print(f"Wrote {OUT_DIR / filename}")

if __name__ == "__main__":
    build()
