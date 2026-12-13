# SOURAJITVFX MULTI-LANGUAGE SERVER SYSTEM

This bundle contains seven importable PTDL_v2 eggs for an existing upstream Pterodactyl Panel backed by Wings and Docker. It does not replace, reinstall, migrate, or modify an existing Panel, Wings installation, database, or server directory. Importing an egg adds a server template; it does not create a server or move application data.

## What runs where

Pterodactyl separates the control plane from application execution. Keep these responsibilities distinct:

| Component | Responsibility |
|---|---|
| Panel | Web interface, administrator and user accounts, server records, schedules, backups configuration, console and SFTP access, egg and Nest management, resource-limit configuration. The Panel coordinates actions; it does not run application processes itself. |
| Wings | Daemon on each Linux node. It receives Panel instructions, creates and supervises server containers, exposes console/SFTP functions, and manages server files and backups. |
| Docker | Container runtime used by Wings to isolate server processes and apply container limits. Each egg selects a compatible runtime image. |
| Nodes and allocations | Nodes are Wings machines registered in the Panel. Allocations are IP/port pairs on a node, assigned to servers and used for network services. |
| Nests and eggs | A Nest groups templates. An egg defines its image, startup, installer, variables, and configuration defaults. These files import as eggs into a Nest you choose; they do not install or change the Panel. |
| Administrators and users | Administrators configure nodes, allocations, Nests, eggs, limits, users, backups, and schedules. Users operate only the servers and actions granted to them. |
| Server limits | CPU, memory, disk, swap, and I/O limits are configured on each server in the Panel. The egg does not grant resources or bypass host/node capacity. |
| Console and SFTP | Wings streams process output and accepts console input. SFTP/file manager access is provided by the Panel/Wings server setup, not by the egg scripts. |
| Backups and schedules | Panel/Wings backup storage and scheduled tasks must already be configured. The eggs do not create a backup destination or schedule. |

The repository also has a separate local `child_process.spawn` process engine. That engine does not call Wings or Docker and does not automatically consume PTDL_v2 JSON. These eggs are for an existing upstream Pterodactyl Panel + Wings deployment.

## Included eggs

| Runtime | Egg JSON | Notes |
|---|---|---|
| Node.js 18, 20, 22, 24 | [`nodejs-generic.json`](../eggs/sourajitvfx/json/nodejs-generic.json) | Each version is an image choice. Node 18 and 20 are EOL; prefer 22 or 24 for supported deployments. |
| Python 3.10, 3.11, 3.12, 3.13 | [`python-generic.json`](../eggs/sourajitvfx/json/python-generic.json) | Each version is an image choice. Python 3.10 is EOL; prefer 3.11–3.13. |
| Bun stable or canary | [`bun-generic.json`](../eggs/sourajitvfx/json/bun-generic.json) | Stable is the general default; canary changes more frequently. |
| Deno | [`deno-generic.json`](../eggs/sourajitvfx/json/deno-generic.json) | Debian Bookworm image. Installer downloads official Deno binary for AMD64/ARM64 and checks its published SHA-256. |
| TypeScript | [`typescript-generic.json`](../eggs/sourajitvfx/json/typescript-generic.json) | Node.js 24 plus project-local `tsx`/TypeScript. This is not a separate TypeScript runtime. |
| Java JAR | [`java-generic.json`](../eggs/sourajitvfx/json/java-generic.json) | Java 8, 11, 17, or 21. Runs a prebuilt JAR; Maven/Gradle source builds are not included. |
| PHP 8.3 CLI | [`php-generic.json`](../eggs/sourajitvfx/json/php-generic.json) | Uses the supplied custom image. Build it on each Wings node first; no Pterodactyl PHP yolk is assumed. |

Node 18/20 and Python 3.10 are included because the specification requested them, not because they are recommended for new deployments. Check upstream support before selecting versions in production.

## Compatibility note for the uploaded legacy Node.js Generic egg

The older 2025 `node.js generic` PTDL_v2 export shared for this project is an upstream Wings/Docker egg, not a configuration file for the repository's local process engine. Its features are already represented by the maintained `eggs/sourajitvfx/json/nodejs-generic.json` egg with safer GitHub token handling, manual-upload mode, branch selection, package management, and validated startup behavior. Import the maintained SOURAJITVFX egg when using a real upstream Panel + Wings deployment; do not overwrite the local Node.js Generic template with the legacy export.

The legacy export should not be used unchanged: it interpolates Git credentials into a remote URL, executes a long shell startup chain, globally updates npm during install, and compares `MAIN_FILE` against the literal string `*.js` (so its JavaScript/TypeScript startup branch selection is unreliable). Its older Node image tags should also be checked against the registry before use.

The local process engine does not execute PTDL_v2 installation scripts. It manages local Node.js/Python child processes directly. For local Node.js servers, the Yarn ENOENT compatibility fix stores an npm-backed Yarn shim in `.panel-runtime/bin`, creates it before npm lifecycle scripts run, and adds that directory to both installation and application PATH. This resolves common `spawnSync('yarn')` executable-not-found errors, but it is not a full Yarn implementation and does not consume `yarn.lock`; npm uses `package-lock.json` when available.

## Before importing

Use the existing Panel and node only if you already have administrator access and the hosting provider permits Wings/Docker containers. Check the following first:

1. The upstream Panel and Wings are installed and working. Wings requires a compatible Linux host and Docker. Some VPS container types, including restricted LXC/OpenVZ, may block Docker unless the provider enables the required features.
2. At least one node is online and has usable allocations for the applications. Network applications should listen on `0.0.0.0` and the server's assigned allocation port. The allocation must be reachable through the host firewall and any provider firewall.
3. The Panel can pull the selected runtime images from GHCR. The host architecture must match the image; the listed images were manifest-checked for linux/amd64 and linux/arm64 on 2026-12-13. Registry availability and tags can change.
4. The Wings node has enough CPU, RAM, disk, and network capacity. Apply per-server limits in the Panel rather than assuming the egg sets them.
5. Public services use valid TLS at the Panel/reverse-proxy layer. Do not expose the Panel, SFTP, or app ports without reviewing firewall rules, TLS, and access controls.
6. You have a backup of important Panel configuration and server data before changing configuration. This workflow only imports new egg records, but normal administrative changes still deserve a recovery plan.

Do not run a new Panel installer, replace Panel/Wings configuration, clear a server directory, or run host-level commands without confirming access and impact with the host administrator. Docker or root access is not assumed.

## Import the eggs safely

1. Sign in to the existing Panel as an administrator. Open **Admin → Nests**. Create a dedicated Nest such as `SOURAJITVFX Multi-Language`, or select a Nest you are authorized to manage. Do not replace or edit Pterodactyl's default eggs.
2. For each JSON file in `eggs/sourajitvfx/json/`, use the Panel's **Import Egg** action from the selected Nest. Select the JSON file, submit, and confirm the egg appears in that Nest. Repeat for all seven files.
3. Check each imported egg's image list and installation script in the Panel. The panel version's import flow can differ slightly, but the JSON uses PTDL_v2 format. The `scripts/sourajitvfx` files are embedded by the generator; do not import these shell files separately.
4. Before creating a production server, select one runtime and one version image. Review the resulting variable defaults and resource limits. Assign a valid node allocation and test using a disposable server and non-sensitive app first.
5. Importing JSON does not download the runtime image immediately; Wings pulls it when it installs/starts a server. Watch the server install console for image-pull or installer errors.

The original files can be regenerated from source with `python3 eggs/sourajitvfx/build_eggs.py`. This rewrites only the seven generated JSON files in this bundle. It does not contact or update a live Panel.

## PHP custom image prerequisite

The PHP egg refers to the local image tag `sourajitvfx-php:8.3`. Before creating a PHP server, an administrator with permission to manage Docker images must build that image on every Wings node that may host the server, using [`Dockerfile`](../eggs/sourajitvfx/images/php/Dockerfile). A container host or Panel user without the required Docker privileges cannot complete this prerequisite. Ask the host operator to build and test the image; do not attempt to install Docker or gain root access through this guide. If the image is not present on the selected node, Wings cannot start the PHP server.

## Common variables and safe deployment

All eggs share these controls unless a runtime-specific description applies:

| Variable | Purpose |
|---|---|
| `GIT_ADDRESS` | HTTPS GitHub repository URL in `https://github.com/OWNER/REPOSITORY` form. Credentials and other hosts are rejected. Blank skips clone. |
| `BRANCH` | Optional branch. Blank uses the repository default branch. |
| `GITHUB_TOKEN` | Optional hidden Panel variable for a private GitHub repository. Use a fine-grained, read-only token scoped to that repository. Never put it in `GIT_ADDRESS`. |
| `USER_UPLOAD` | Set to `1` for SFTP/File Manager deployment. Install skips cloning; startup also disables automatic Git updates. |
| `AUTO_UPDATE` | Set to `1` to request a fast-forward-only Git pull at startup. Requires an existing checkout and matching remote. Avoid enabling it when the branch may rewrite history or when unattended code changes are not acceptable. |
| `SERVER_PORT` | Primary Pterodactyl allocation. Set by the Panel and read-only in the egg. |
| `PORT` | Convenience alias to the primary allocation for frameworks that read `PORT`. |
| `TZ` | Time zone, default `UTC`. |
| `BOT_TOKEN`, `API_KEY`, `DATABASE_URL` | Optional hidden application-specific environment values; edit or remove as appropriate for your application. |

The installer will not clone into a non-empty server directory. It refuses to repoint a Git checkout whose origin differs from `GIT_ADDRESS`. Back up existing files and choose manual upload mode when preserving a preloaded directory. Do not delete files to make cloning succeed unless you have verified a separate backup and intend to replace them.

For private GitHub repositories, add the token through the Panel's server variables, not the repository URL. The scripts use a temporary askpass helper and do not store a token in the Git remote. At startup they remove `GITHUB_TOKEN` from the launched application environment. Panel variables remain sensitive administrator-managed values and may be available to authorized administrators; rotate a token if it is exposed. The Git checkout and package lifecycle scripts execute repository code, so only deploy code you trust.

Git clone, dependency installation, and Git updates run during server install/start and can take time or fail if the node has no outbound network access. Logs are available in the Panel console. Do not put secrets in command-line arguments or repository files.

### Bind application ports

The eggs pass `SERVER_PORT` and `PORT`, but most Node, Python, Bun, Deno, TypeScript, and Java apps must be configured in their own code or framework settings to bind `0.0.0.0` and use the assigned port. Do not hard-code a different port or bind only to `127.0.0.1`; external routing will fail. PHP's built-in web startup uses `0.0.0.0:$SERVER_PORT`. Each server needs a matching allocation, and the node/provider firewall must allow the required traffic.

## Runtime-specific variables and startup

The launcher checks entry paths and limits startup to supported command forms. It does not run shell chains, arbitrary executables, or unvalidated shell syntax. Set startup values without `;`, `&&`, pipes, or command substitution.

- **Node.js:** `MAIN_FILE` defaults to `index.js`. `APP_STARTUP=auto` runs `npm start` when `package.json` exists, otherwise runs the entry file. You may choose `npm start`, `npm run SCRIPT`, or `node FILE [ARGS...]`. `NPM_INSTALL_MODE=auto` uses `npm ci` when a lock file exists and otherwise `npm install`; `ci`, `install`, and `none` are alternatives. `NODE_PACKAGES` adds packages and `UNNODE_PACKAGES` removes packages. `NODE_ARGS` applies only to direct `node FILE` startup.
- **Python:** `PY_FILE` defaults to `main.py`. The launcher creates a server-local `.python-venv`, installs `REQUIREMENTS_FILE` (default `requirements.txt`) when present, and supports `PY_PACKAGES` and `UNPY_PACKAGES`. Startup is `auto`, `python FILE [ARGS...]`, or `python3 FILE [ARGS...]`.
- **Bun:** `MAIN_FILE` defaults to `index.ts`. `APP_STARTUP=auto` runs `bun run start` when a package manifest exists, otherwise `bun run MAIN_FILE`. `BUN_INSTALL_MODE` accepts `auto`, `frozen`, or `none`. `BUN_PACKAGES` and `RMBUN_PACKAGES` add and remove packages.
- **Deno:** `MAIN_FILE` defaults to `main.ts`. `DENO_VERSION` accepts `latest` or a numeric release. `APP_STARTUP=auto` runs `deno task start` when a Deno config exists, otherwise `deno run MAIN_FILE`. `DENO_PERMISSIONS` defaults to `--allow-net --allow-env`; add only permissions your app needs. The launcher validates allowed permission flag forms.
- **TypeScript:** `TS_FILE` defaults to `src/index.ts`. The egg runs Node 24 with local `tsx` and TypeScript dependencies. `APP_STARTUP=auto` runs `npm start` if defined, otherwise `tsx TS_FILE`. You can also set `npm start` or `npm run SCRIPT`. npm dependency mode and package add/remove variables match Node.js.
- **Java:** `JAR_FILE` defaults to `server.jar`. Upload or clone a prebuilt JAR. `JVM_FLAGS` adds JVM options such as `-Xms256M -Xmx1024M`; set values within the server's memory limit. `JAVA_ARGS` passes application arguments.
- **PHP:** Default startup uses PHP's built-in web server, serving `public/` when present or the project root otherwise. `APP_STARTUP` accepts `php FILE` for a CLI application or `php-server DOCROOT` for the web server. `COMPOSER_PACKAGES` and `COMPOSER_REMOVE` manage Composer packages. The custom image includes Composer.

## Administrators: server provisioning and operations

1. Create or select a user account in the Panel and grant only the necessary server permissions.
2. Create a server from the chosen imported egg. Select a node, runtime image/version, allocation, and CPU/memory/disk limits that fit both the host and workload.
3. Set the application variables, then select Git clone or manual upload. For uploads, set `USER_UPLOAD=1`, upload files using SFTP/File Manager, and confirm the expected startup file or JAR is present.
4. Install the server and inspect installer output. Start it and confirm the console shows the application's ready message and the expected bound port.
5. Verify access from outside the node. Configure app-level TLS or a trusted reverse proxy as appropriate. Restrict database and management ports.
6. Configure backups to a working storage destination and test restore procedures. Set schedules only after verifying timezone and retention. The egg does not configure either feature.
7. Test stop, restart, console, SFTP, and backup recovery before handing the server to an end user.

## Future egg imports

To add another runtime, obtain a PTDL_v2 JSON from a trusted source or create and review one. Check its Docker image, supported architectures, install image and script, startup command, variables, and secret handling. Import it into a dedicated Nest through the same Panel workflow. Do not modify default Nests or assume an egg can satisfy a runtime whose image, required extensions, or host prerequisites are absent.

The generated eggs are small server templates, not a multi-tenant control-plane rewrite. Features such as custom billing, a new user/role system, richer package dashboards, application-level auto-port detection, deployment previews, or automated image building require separate application development and/or host-level operations.

## Validation and known boundaries

The generated JSON and embedded install scripts are statically checked for PTDL_v2 structure and shell syntax. Runtime shell scripts and the generator are syntax-checked. This sandbox does not have Docker, and no live Panel/Wings import, image pull, installer execution, server start, networking, SFTP, or backup test has been performed. Perform a disposable-server test on the actual Panel and node before production use.

The template set includes EOL versions as requested. Upstream image tags and runtime support can change after the check date. Recheck official lifecycle pages and image registries before upgrading production servers.

## References

- [Pterodactyl custom egg guide](https://docs.pterodactyl.io/v1/guides/egg-creation/creating-custom-egg)
- [Pterodactyl egg install-script guide](https://docs.pterodactyl.io/v1/guides/egg-creation/egg-install-script)
- [Pterodactyl Docker image guide](https://docs.pterodactyl.io/v1/guides/egg-creation/egg-docker-images)
- [Wings installation guide](https://docs.pterodactyl.io/v1/wings/installing)
- [Maintained generic eggs](https://github.com/pterodactyl/generic-eggs)
- [Pterodactyl yolks](https://github.com/pterodactyl/yolks)
- [Node.js release status](https://nodejs.org/en/about/previous-releases)
- [Python version status](https://devguide.python.org/versions/)
- [PHP 8.3 CLI image](https://hub.docker.com/_/php)
