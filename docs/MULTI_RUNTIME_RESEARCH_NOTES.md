# Research notes for the multi-runtime update

Date checked: 2026-12-13.

- Official Pterodactyl custom egg guide: https://docs.pterodactyl.io/v1/guides/egg-creation/creating-custom-egg
  - Eggs are imported from JSON into a Nest. Egg configuration includes Docker images, variables, startup/configuration, and install scripts. The guide warns not to modify default Nests/Eggs because updates may override changes. For runtime images, the image must include a `container` user with home `/home/container`.
- Official Pterodactyl egg install-script guide: https://docs.pterodactyl.io/v1/guides/egg-creation/egg-install-script
  - Install scripts execute in a separate, temporary Docker image. Only `/mnt/server` persists into the server container. Runtime dependencies must be included in the runtime image, not installed solely in the installer image. The documented official installer images include `ghcr.io/ptero-eggs/installers:alpine`, `:debian`, and `:ubuntu`.
- Official egg Docker-image guide: https://docs.pterodactyl.io/v1/guides/egg-creation/egg-docker-images
  - Pterodactyl yolks are Docker images selected per egg. Multiple image labels can be offered. Image architecture must be confirmed for the host.
- Official Wings install guide: https://docs.pterodactyl.io/v1/wings/installing
  - Wings requires Linux capable of running Docker; Docker is a dependency. LXC/OpenVZ may not support this without host changes. Wings/node configuration, daemonization, and allocations are distinct from Panel-only local process launch.
- Official maintained generic eggs repo: https://github.com/pterodactyl/generic-eggs
  - Search results confirm the generic catalog contains Node.js, Python, Deno, Bun, Java and related language eggs. Verify concrete filenames/tags before copying/importing.
- Official generic Python egg source: https://raw.githubusercontent.com/pterodactyl/generic-eggs/main/python/egg-python-generic.json
  - Current PTDL_v2 JSON as fetched. Offers Python 3.13, 3.12, 3.11 Debian and 3.10 Debian images. The startup handles optional Git update, packages via pip `--prefix .local`, requirements file and selected Python file. Its install script clones only into an empty server directory and avoids replacing unrelated files; token variables in this upstream version are visible egg variables, so do not copy this credential design unchanged.
- Parkervcp generic Node.js egg source: https://raw.githubusercontent.com/parkervcp/eggs/master/generic/nodejs/egg-node-js-generic.json
  - PTDL_v2 template with git/branch/manual upload, npm package variables, entry file, args, Node 18/20 legacy image tags and `npm install`. This fetched file is dated 2024 and is not suitable as-is for requested current Node 24; avoid copying its old tags or embedding credentials into clone URLs.
- Current official docs search: https://eggs.pterodactyl.io/egg/generic-python-generic/ reports Python 3.13 as a supported image; https://eggs.pterodactyl.io/egg/generic-bun/ and `/egg/generic-deno-generic/` identify Bun and Deno generic templates.

Architecture note to retain: this repository's `ServerProcessManager` is a bespoke local `child_process.spawn` engine and does not call Wings or Docker. Standard PTDL_v2 eggs and install scripts are consumed by a real Pterodactyl Panel + Wings deployment, not automatically executed by this local engine. Do not claim that exporting egg JSON alone adds Git clone, package installation, resource isolation, SFTP, or Docker functionality to this repo.

## Current runtime catalogue verification

The maintained catalogue (https://eggs.pterodactyl.io/eggs/generic/) lists Node.js, Python, Bun, Deno, Java, and other runtimes, but no PHP or standalone TypeScript egg. Current upstream Node JSON (https://raw.githubusercontent.com/pterodactyl/generic-eggs/main/nodejs/egg-node-js-generic.json) uses `ghcr.io/pterodactyl/yolks:nodejs_18_debian`, `nodejs_20_debian`, `nodejs_22`, and `nodejs_24`. GHCR manifest checks on 2026-12-13 found linux/amd64 and linux/arm64 for each. Official Node status (https://nodejs.org/en/about/previous-releases) lists 18 and 20 as EOL and 22 and 24 as LTS. TypeScript uses Node 24 and local `tsx`, not a separate runtime image.

Current upstream Python JSON (https://raw.githubusercontent.com/pterodactyl/generic-eggs/main/python/egg-python-generic.json) uses `python_3.10_debian`, `python_3.11_debian`, `python_3.12`, and `python_3.13`; GHCR manifest checks on 2026-12-13 found linux/amd64 and linux/arm64 for each. Official Python status (https://devguide.python.org/versions/) lists 3.10 as EOL since 2026-10-01 and 3.11–3.13 as supported.

Chosen Bun `bun_latest`/`bun_canary`, Debian Bookworm, Java 8/11/17/21, and official Bookworm installer tags returned linux/amd64 and linux/arm64 in GHCR manifest checks on 2026-12-13. Sources: https://github.com/pterodactyl/yolks and https://github.com/pterodactyl/generic-eggs. Deno latest release metadata (https://api.github.com/repos/denoland/deno/releases/latest) reported v2.9.9 with x86_64 and aarch64 Linux assets and published SHA-256 checksums. No PHP tag was found in checked Pterodactyl yolks; `php:8.3-cli-bookworm` has amd64 and arm64, so a custom compatible image recipe is supplied instead.

Security caveat: some upstream templates construct credentials into HTTPS clone URLs. This bundle instead uses an optional hidden token variable with a temporary `GIT_ASKPASS` helper, avoids token-bearing remote URLs, and strips the token from the application environment before launch. Panel variables remain administrator-managed secrets, not a dedicated vault. Git and dependency installation execute untrusted code and rely on correctly configured Wings/Docker isolation.
