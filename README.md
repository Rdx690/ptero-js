# SOURAJITVFX MULTI-LANGUAGE SERVER SYSTEM

A lightweight, single-process Pterodactyl-compatible panel for hosting generic Node.js and Python applications. It includes a modernized admin interface, a local process engine, file manager, console, backups, and SQLite/MySQL support.

> Based on the Pterodactyl Panel v1.15.2 project. Licensed under MIT; see [LICENSE](LICENSE).

## Runtime templates

New installations seed two generic application templates:

- **Node.js Generic** — launches `npm start`; the installer creates a minimal `package.json` and `index.js` starter when needed.
- **Python Generic** — launches `python3 main.py`; a minimal `main.py` starter is created when needed.

Use File Manager or upload tooling to add your application files. Set the startup file and command when creating a server. Commands are tokenized and launched without a shell; generic startup is restricted to Node/npm-compatible or Python executables. The panel passes egg variables and the assigned `SERVER_PORT` to the child process.

Legacy Minecraft eggs and Java support are no longer seeded or offered for new server creation. Existing database rows and server folders are intentionally preserved rather than destructively removed; existing legacy servers may still depend on Java-specific code.

## Upstream Pterodactyl runtime eggs

This repository also includes seven importable PTDL_v2 eggs for Node.js, Python, Bun, Deno, TypeScript, Java, and PHP. They target an existing upstream Pterodactyl Panel + Wings + Docker deployment; the repository's local process engine does not run those eggs. See the [SOURAJITVFX egg import and operations guide](docs/SOURAJITVFX_MULTI_LANGUAGE_EGG_GUIDE.md) and the generated JSON files under `eggs/sourajitvfx/json/`.

## Quick start

On a Linux VPS or compatible container:

```bash
git clone https://github.com/Rdx690/ptero-js.git
cd ptero-js
bash install.sh
```

The installer sets up Node.js 22+, Python 3, PM2, SQLite, the panel dependencies, and an administrator account.

For development:

```bash
npm install
cp .env.example .env
npx tsx scripts/cli.ts seed
npm run dev
```

## Installer shortcuts

| Command | Action |
|---|---|
| `bash install.sh` | Interactive install/update/admin menu |
| `bash install.sh status` | Show panel, Node.js, Python 3, and PM2 status |
| `bash install.sh start` / `stop` / `restart` | Control the panel service |

## CLI

```bash
npx tsx scripts/cli.ts migrate
npx tsx scripts/cli.ts seed
npx tsx scripts/cli.ts create-admin <email> <user> <pass>
npx tsx scripts/cli.ts db-backup
npx tsx scripts/cli.ts db-restore <path-to-sql>
```

## Project structure

```text
backend/     Express APIs, WebSocket console, database, generic process engine
frontend/    Pterodactyl-compatible client assets and themes
scripts/     Admin, database, and service utilities
registry/    Theme and extension catalog
server.ts    Application entry point
install.sh   Linux/VPS installer and updater
```
