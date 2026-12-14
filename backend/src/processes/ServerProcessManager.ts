import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config/index';
import { db } from '../database/connection';
import { ensureJavaRuntime } from '../minecraft/java';
import { installMinecraftServer, SupportedSoftware, writeEulaFile, writeServerProperties } from '../minecraft/software';
import { logger } from '../utils/logger';
import { buildSafeServerJavaArgs, parseCommandArgs, renderStartupCommand } from '../utils/startup';

export type ServerPowerState = 'offline' | 'starting' | 'running' | 'stopping';

export interface ServerStats {
    memory_bytes: number;
    memory_limit_bytes: number;
    cpu_absolute: number;
    network: { rx_bytes: number; tx_bytes: number };
    uptime: number;
    state: ServerPowerState;
    disk_bytes: number;
}

interface ManagedServer {
    uuid: string;
    serverId: number;
    process: ChildProcess | null;
    state: ServerPowerState;
    startedAt: number | null;
    logs: string[];
    stopRequested: boolean;
    stopTimer: NodeJS.Timeout | null;
    restartTimestamps: number[];
    lastCpuTicks: number | null;
    lastSampleAt: number | null;
    diskSizeUpdatedAt: number;
    diskSizePromise: Promise<number> | null;
    pendingFileLogs: string[];
    logFlushTimer: NodeJS.Timeout | null;
    stats: ServerStats;
}

type WsListener = (event: string, data: string) => void;

const MAX_LOG_BUFFER = 500;
const DISK_CACHE_TTL_MS = 20_000;
const LOG_FLUSH_INTERVAL_MS = 100;
const LOG_FLUSH_BATCH_SIZE = 64;

// Keep application/system messages clean; the frontend terminal owns its prompt styling.
export function formatJtgConsoleLine(message: string): string {
    return message;
}

export async function computeDirectorySizeAsync(dirPath: string): Promise<number> {
    try {
        await fs.promises.access(dirPath);
    } catch {
        return 0;
    }

    let total = 0;
    const stack: string[] = [dirPath];

    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(current, { withFileTypes: true });
        } catch {
            continue;
        }

        const filePaths: string[] = [];
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.isFile()) {
                filePaths.push(full);
            }
        }

        for (let i = 0; i < filePaths.length; i += 64) {
            const batch = filePaths.slice(i, i + 64);
            const sizes = await Promise.all(
                batch.map(async (filePath) => {
                    try {
                        const st = await fs.promises.stat(filePath);
                        return st.size;
                    } catch {
                        return 0;
                    }
                })
            );
            for (const sz of sizes) {
                total += sz;
            }
        }
    }

    return total;
}

async function readProcessMemoryAndCpuAsync(pid: number): Promise<{ rssBytes: number; cpuTicks: number } | null> {
    try {
        const [statusStr, statStr] = await Promise.all([
            fs.promises.readFile(`/proc/${pid}/status`, 'utf8'),
            fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'),
        ]);
        const vmRssMatch = statusStr.match(/VmRSS:\s+(\d+)\s+kB/);
        const rssBytes = vmRssMatch ? Number(vmRssMatch[1]) * 1024 : 0;

        const rparen = statStr.lastIndexOf(')');
        const fields = statStr.slice(rparen + 2).split(/\s+/);
        const utime = Number(fields[11] || 0);
        const stime = Number(fields[12] || 0);
        return { rssBytes, cpuTicks: utime + stime };
    } catch {
        return null;
    }
}

async function readHostNetworkBytesAsync(): Promise<{ rx: number; tx: number }> {
    try {
        const netDev = await fs.promises.readFile('/proc/net/dev', 'utf8');
        let rx = 0;
        let tx = 0;
        for (const line of netDev.split('\n').slice(2)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('lo:')) continue;
            const parts = trimmed.split(/[:\s]+/).filter(Boolean);
            if (parts.length >= 10) {
                rx += Number(parts[1] || 0);
                tx += Number(parts[9] || 0);
            }
        }
        return { rx, tx };
    } catch {
        return { rx: 0, tx: 0 };
    }
}

class ServerProcessManager {
    private servers = new Map<string, ManagedServer>();
    private listeners = new Map<string, Set<WsListener>>();
    private monitorInterval: NodeJS.Timeout | null = null;
    private isSampling = false;
    private shuttingDown = false;
    private startPromises = new Map<number, Promise<void>>();
    private installPromises = new Map<number, Promise<void>>();

    startMonitor(): void {
        if (this.monitorInterval) return;
        this.monitorInterval = setInterval(() => {
            this.sampleAllServers().catch((err) => logger.error('Monitor sample error', { err: String(err) }));
        }, 2000);
    }

    stopMonitor(): void {
        if (this.monitorInterval) {
            clearInterval(this.monitorInterval);
            this.monitorInterval = null;
        }
    }

    getServerDir(uuid: string): string {
        const dir = path.join(config.paths.serversDir, uuid);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    private refreshDiskSize(managed: ManagedServer): Promise<number> {
        if (managed.diskSizePromise) return managed.diskSizePromise;
        const dirPath = this.getServerDir(managed.uuid);
        managed.diskSizePromise = computeDirectorySizeAsync(dirPath)
            .then((size) => {
                managed.stats.disk_bytes = size;
                managed.diskSizeUpdatedAt = Date.now();
                return size;
            })
            .catch(() => managed.stats.disk_bytes)
            .finally(() => {
                managed.diskSizePromise = null;
            });
        return managed.diskSizePromise;
    }

    invalidateDiskCache(uuid: string): void {
        const managed = this.servers.get(uuid);
        if (managed) {
            managed.diskSizeUpdatedAt = 0;
        }
    }

    private getOrCreateManaged(serverId: number, uuid: string, memoryMb: number): ManagedServer {
        let managed = this.servers.get(uuid);
        if (!managed) {
            const logFile = path.join(config.paths.logsDir, `server-${uuid}.log`);
            let initialLogs: string[] = [];
            if (fs.existsSync(logFile)) {
                try {
                    initialLogs = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-MAX_LOG_BUFFER);
                } catch {
                    initialLogs = [];
                }
            }
            managed = {
                uuid,
                serverId,
                process: null,
                state: 'offline',
                startedAt: null,
                logs: initialLogs,
                stopRequested: false,
                stopTimer: null,
                restartTimestamps: [],
                lastCpuTicks: null,
                lastSampleAt: null,
                diskSizeUpdatedAt: 0,
                diskSizePromise: null,
                pendingFileLogs: [],
                logFlushTimer: null,
                stats: {
                    memory_bytes: 0,
                    memory_limit_bytes: memoryMb * 1024 * 1024,
                    cpu_absolute: 0,
                    network: { rx_bytes: 0, tx_bytes: 0 },
                    uptime: 0,
                    state: 'offline',
                    disk_bytes: 0,
                },
            };
            this.servers.set(uuid, managed);
            void this.refreshDiskSize(managed);
        }
        managed.stats.memory_limit_bytes = Math.max(0, Number(memoryMb || 0)) * 1024 * 1024;
        return managed;
    }

    subscribe(uuid: string, listener: WsListener): () => void {
        if (!this.listeners.has(uuid)) {
            this.listeners.set(uuid, new Set());
        }
        this.listeners.get(uuid)!.add(listener);
        return () => {
            const set = this.listeners.get(uuid);
            if (set) {
                set.delete(listener);
                if (set.size === 0) this.listeners.delete(uuid);
            }
        };
    }

    emit(uuid: string, event: string, data: string): void {
        const set = this.listeners.get(uuid);
        if (!set) return;
        for (const cb of set) {
            try {
                cb(event, data);
            } catch {
                // ignore listener failure
            }
        }
    }

    private async flushLogFile(managed: ManagedServer): Promise<void> {
        if (managed.logFlushTimer) {
            clearTimeout(managed.logFlushTimer);
            managed.logFlushTimer = null;
        }
        if (managed.pendingFileLogs.length === 0) return;
        const payload = managed.pendingFileLogs.join('');
        managed.pendingFileLogs.length = 0;
        try {
            await fs.promises.appendFile(path.join(config.paths.logsDir, `server-${managed.uuid}.log`), payload);
        } catch {
            // ignore
        }
    }

    private appendLog(uuid: string, managed: ManagedServer, line: string, wsEvent = 'console output'): void {
        const clean = line.replace(/\r?\n$/, '');
        const timestamped = `${new Date().toISOString()} ${clean}`;
        managed.logs.push(timestamped);
        if (managed.logs.length > MAX_LOG_BUFFER) {
            managed.logs.shift();
        }
        managed.pendingFileLogs.push(timestamped + '\n');
        if (managed.pendingFileLogs.length >= LOG_FLUSH_BATCH_SIZE) {
            void this.flushLogFile(managed);
        } else if (!managed.logFlushTimer) {
            managed.logFlushTimer = setTimeout(() => {
                void this.flushLogFile(managed);
            }, LOG_FLUSH_INTERVAL_MS);
        }
        this.emit(uuid, wsEvent, clean);
    }

    getLogs(uuid: string): string[] {
        return this.servers.get(uuid)?.logs || [];
    }

    async getStats(serverId: number, uuid: string, memoryMb: number): Promise<ServerStats> {
        const managed = this.getOrCreateManaged(serverId, uuid, memoryMb);
        if (managed.diskSizeUpdatedAt === 0) {
            await this.refreshDiskSize(managed);
        } else if (Date.now() - managed.diskSizeUpdatedAt > DISK_CACHE_TTL_MS) {
            void this.refreshDiskSize(managed);
        }
        managed.stats.uptime = managed.startedAt ? Date.now() - managed.startedAt : 0;
        managed.stats.state = managed.state;
        return { ...managed.stats };
    }

    getState(uuid: string): ServerPowerState {
        return this.servers.get(uuid)?.state || 'offline';
    }

    private async loadServerContext(serverId: number) {
        const server = await db.queryOne<any>(
            `SELECT s.*, e.software_type, e.config_stop, e.config_startup, a.port AS primary_port, a.ip AS primary_ip
             FROM servers s
             JOIN eggs e ON e.id = s.egg_id
             LEFT JOIN allocations a ON a.id = s.allocation_id
             WHERE s.id = ?`,
            [serverId]
        );
        if (!server) throw new Error('Server not found');
        const vars = await db.query<{ env_variable: string; variable_value: string }>(
            `SELECT ev.env_variable, COALESCE(sv.variable_value, ev.default_value) AS variable_value
             FROM egg_variables ev
             LEFT JOIN server_variables sv ON sv.variable_id = ev.id AND sv.server_id = ?
             WHERE ev.egg_id = ?`,
            [serverId, server.egg_id]
        );
        const envMap: Record<string, string> = {};
        for (const v of vars) {
            envMap[v.env_variable] = v.variable_value;
        }
        return { server, envMap };
    }

    private async runInstallCommand(
        server: any,
        managed: ManagedServer,
        serverDir: string,
        executable: string,
        args: string[],
        label: string
    ): Promise<void> {
        this.appendLog(server.uuid, managed, `Running ${label}: ${executable} ${args.join(' ')}`, 'install output');
        await new Promise<void>((resolve, reject) => {
            const child = spawn(executable, args, {
                cwd: serverDir,
                env: {
                    ...process.env,
                    PATH: [
                        path.join(serverDir, '.panel-runtime', 'bin'),
                        path.join(serverDir, 'node_modules', '.bin'),
                        process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
                    ].join(path.delimiter),
                    HOME: serverDir,
                    CI: '1',
                    npm_config_audit: 'false',
                    npm_config_fund: 'false',
                    PIP_DISABLE_PIP_VERSION_CHECK: '1',
                },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let settled = false;
            let stdout = '';
            let stderr = '';
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (error) reject(error);
                else resolve();
            };
            const consume = (chunk: Buffer, isError: boolean) => {
                const value = (isError ? stderr : stdout) + chunk.toString('utf8');
                const lines = value.split(/\r\n|\n|\r/);
                const carry = lines.pop() || '';
                if (isError) stderr = carry;
                else stdout = carry;
                for (const line of lines) {
                    if (line) this.appendLog(server.uuid, managed, line, 'install output');
                }
            };
            child.stdout?.on('data', (chunk: Buffer) => consume(chunk, false));
            child.stderr?.on('data', (chunk: Buffer) => consume(chunk, true));
            child.once('error', (err) => finish(new Error(`${label} could not start: ${err.message}`)));
            child.once('close', (code, signal) => {
                if (stdout) this.appendLog(server.uuid, managed, stdout, 'install output');
                if (stderr) this.appendLog(server.uuid, managed, stderr, 'install output');
                if (code === 0) finish();
                else finish(new Error(`${label} failed (exit code ${code ?? 'null'}, signal ${signal ?? 'none'}).`));
            });
            const timeout = setTimeout(() => {
                child.kill('SIGTERM');
                setTimeout(() => child.kill('SIGKILL'), 5000);
                finish(new Error(`${label} timed out after 10 minutes.`));
            }, 10 * 60 * 1000);
        });
    }

    private ensureYarnCompatibilityShim(serverDir: string, server: any, managed: ManagedServer): void {
        const binDir = path.join(serverDir, '.panel-runtime', 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const yarnShim = path.join(binDir, 'yarn');
        const source = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const filtered = args.filter((arg) => !['--frozen-lockfile', '--immutable', '--non-interactive', '--pure-lockfile'].includes(arg));
let npmArgs;
if (filtered.length === 0 || filtered[0] === 'install') npmArgs = ['install', ...filtered.slice(1)];
else if (filtered[0] === 'add') npmArgs = ['install', '--save', ...filtered.slice(1)];
else if (filtered[0] === 'remove' || filtered[0] === 'uninstall') npmArgs = ['uninstall', ...filtered.slice(1)];
else if (filtered[0] === 'run') npmArgs = ['run', ...filtered.slice(1)];
else if (filtered[0] === '--version' || filtered[0] === '-v') { console.log('1.22.22-compatible npm shim'); process.exit(0); }
else if (['start', 'test', 'build', 'dev'].includes(filtered[0])) npmArgs = ['run', ...filtered];
else npmArgs = filtered;
const result = spawnSync(process.env.NPM_BINARY || 'npm', npmArgs, { stdio: 'inherit', env: process.env });
if (result.error) { console.error(result.error.message); process.exit(127); }
process.exit(result.status === null ? 1 : result.status);
`;
        fs.writeFileSync(yarnShim, source, { mode: 0o755 });
        fs.chmodSync(yarnShim, 0o755);
        this.appendLog(server.uuid, managed, 'Yarn compatibility shim ready in .panel-runtime/bin (npm-backed).', 'install output');
    }

    private async installGenericDependencies(
        server: any,
        envMap: Record<string, string>,
        managed: ManagedServer,
        serverDir: string,
        type: 'nodejs' | 'python'
    ): Promise<void> {
        if (type === 'nodejs') {
            const packagePath = path.join(serverDir, 'package.json');
            if (!fs.existsSync(packagePath)) return;
            try {
                JSON.parse(fs.readFileSync(packagePath, 'utf8'));
            } catch (err) {
                throw new Error(`Invalid package.json: ${(err as Error).message}`);
            }
            // Create the shim BEFORE npm install/ci so lifecycle scripts can resolve
            // spawnSync('yarn'). Store it outside node_modules because npm ci deletes that folder.
            this.ensureYarnCompatibilityShim(serverDir, server, managed);
            const packageLock = path.join(serverDir, 'package-lock.json');
            const args = packageLock && fs.existsSync(packageLock)
                ? ['ci', '--no-audit', '--no-fund']
                : ['install', '--no-audit', '--no-fund'];
            if (fs.existsSync(path.join(serverDir, 'yarn.lock')) && !fs.existsSync(packageLock)) {
                this.appendLog(server.uuid, managed, 'yarn.lock detected; npm will install from package.json (Yarn lockfile is not consumed by npm).', 'install output');
            }
            await this.runInstallCommand(server, managed, serverDir, process.env.NPM_BINARY || 'npm', args, 'Node.js dependency installation');
            return;
        }

        const requirements = path.join(serverDir, 'requirements.txt');
        if (!fs.existsSync(requirements)) {
            this.appendLog(server.uuid, managed, 'No requirements.txt found; skipping Python dependency installation.', 'install output');
            return;
        }
        const python = process.env.PYTHON_BINARY || 'python3';
        const venvPython = path.join(serverDir, '.venv', 'bin', 'python');
        if (!fs.existsSync(venvPython)) {
            await this.runInstallCommand(server, managed, serverDir, python, ['-m', 'venv', '.venv'], 'Python virtual environment setup');
        }
        if (!fs.existsSync(venvPython)) {
            throw new Error('Python virtual environment was not created. Install the OS python3-venv package and retry.');
        }
        await this.runInstallCommand(server, managed, serverDir, venvPython, ['-m', 'pip', 'install', '-r', 'requirements.txt'], 'Python requirements installation');
        const extraPackages = String(envMap.PYTHON_PACKAGES || '').trim();
        if (extraPackages) {
            const packages = parseCommandArgs(extraPackages);
            if (packages.length) {
                await this.runInstallCommand(server, managed, serverDir, venvPython, ['-m', 'pip', 'install', ...packages], 'Additional Python package installation');
            }
        }
    }

    async installServer(serverId: number): Promise<void> {
        const pending = this.installPromises.get(serverId);
        if (pending) return pending;
        const task = this.installServerInternal(serverId);
        this.installPromises.set(serverId, task);
        try {
            await task;
        } finally {
            if (this.installPromises.get(serverId) === task) this.installPromises.delete(serverId);
        }
    }

    private async installServerInternal(serverId: number): Promise<void> {
        const { server, envMap } = await this.loadServerContext(serverId);
        const managed = this.getOrCreateManaged(server.id, server.uuid, server.memory);
        const serverDir = this.getServerDir(server.uuid);
        // Reinstall must never modify files while the server process is still using them.
        if (managed.process) {
            await this.stopServer(serverId, true);
            await this.waitForOffline(server.uuid, 5000);
        }
        await db.execute("UPDATE servers SET status = 'installing' WHERE id = ?", [server.id]);
        this.emit(server.uuid, 'install started', '');
        try {
            const type = String(server.software_type || '').toLowerCase();
            if (type === 'nodejs' || type === 'python') {
                const startupFile = String(envMap.STARTUP_FILE || (type === 'nodejs' ? 'index.js' : 'main.py'));
                if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(startupFile) || startupFile.split('/').includes('..')) {
                    throw new Error('Startup file must be a safe relative path inside the server directory.');
                }
                fs.mkdirSync(path.dirname(path.join(serverDir, startupFile)), { recursive: true });
                const entry = path.join(serverDir, startupFile);
                if (!fs.existsSync(entry)) {
                    fs.writeFileSync(entry, type === 'nodejs'
                        ? "const http = require('node:http');\nconst port = Number(process.env.SERVER_PORT || 3000);\nhttp.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Node.js app is ready\\n'); }).listen(port, '0.0.0.0', () => console.log(`Node.js app listening on ${port}`));\n"
                        : "from http.server import BaseHTTPRequestHandler, HTTPServer\nimport os\nclass Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.send_header('Content-Type', 'text/plain; charset=utf-8')\n        self.end_headers()\n        self.wfile.write(b'Python app is ready\\n')\nport = int(os.environ.get('SERVER_PORT', '3000'))\nprint(f'Python app listening on {port}')\nHTTPServer(('0.0.0.0', port), Handler).serve_forever()\n");
                }
                if (type === 'nodejs') {
                    const packagePath = path.join(serverDir, 'package.json');
                    if (!fs.existsSync(packagePath)) {
                        fs.writeFileSync(packagePath, JSON.stringify({ name: 'pterodactyl-app', version: '1.0.0', private: true, scripts: { start: `node ${startupFile}` } }, null, 2) + '\n');
                    }
                }
                await this.installGenericDependencies(server, envMap, managed, serverDir, type);
                this.appendLog(server.uuid, managed, `${type === 'nodejs' ? 'Node.js' : 'Python'} application files are ready.`, 'install output');
            } else {
                const software = (server.software_type || 'paper') as SupportedSoftware;
                const mcVersion = envMap.MINECRAFT_VERSION || 'latest';
                const jarFile = envMap.SERVER_JARFILE || 'server.jar';
                const { installedMcVersion } = await installMinecraftServer({
                    serverDir, software, mcVersion, jarFile, buildNumber: envMap.BUILD_NUMBER,
                    loaderVersion: envMap.LOADER_VERSION, forgeVersion: envMap.FORGE_VERSION,
                    neoforgeVersion: envMap.NEOFORGE_VERSION, serverPort: server.primary_port || 25565,
                    serverName: server.name, acceptEula: true,
                    onLog: (line) => this.appendLog(server.uuid, managed, line, 'install output'),
                });
                fs.writeFileSync(path.join(serverDir, '.mc-version'), installedMcVersion + '\n');
            }
            await db.execute('UPDATE servers SET status = NULL, installed_at = CURRENT_TIMESTAMP WHERE id = ?', [server.id]);
            this.emit(server.uuid, 'install completed', '');
        } catch (err) {
            const msg = `Installation failed: ${(err as Error).message}`;
            this.appendLog(server.uuid, managed, msg, 'daemon error');
            await db.execute('UPDATE servers SET status = NULL WHERE id = ?', [server.id]);
            this.emit(server.uuid, 'install completed', '');
            throw err;
        }
    }

    async handlePowerAction(serverId: number, signal: 'start' | 'stop' | 'restart' | 'kill'): Promise<void> {
        const { server } = await this.loadServerContext(serverId);
        if (server.status === 'suspended') {
            throw new Error('Server is suspended');
        }
        if (server.status === 'installing') {
            throw new Error('Server is currently installing');
        }

        switch (signal) {
            case 'start':
                await this.startServer(serverId);
                break;
            case 'stop':
                await this.stopServer(serverId, false);
                break;
            case 'kill':
                await this.stopServer(serverId, true);
                break;
            case 'restart':
                await this.stopServer(serverId, false);
                // Never start a second copy while the previous process (or its npm/yarn
                // descendants) is still alive. The old implementation ignored timeout and
                // startServer then silently returned because managed.process was still set.
                await this.waitForOffline(server.uuid, 30_000);
                await this.startServer(serverId);
                break;
        }
    }

    private async waitForOffline(uuid: string, timeoutMs: number): Promise<void> {
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeoutMs) {
            const managed = this.servers.get(uuid);
            if (!managed?.process) return;
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        const managed = this.servers.get(uuid);
        if (managed?.process) {
            throw new Error(`Timed out waiting for server ${uuid} to stop; the child process is still running.`);
        }
    }

    private signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
        if (!child.pid) return;
        try {
            if (process.platform !== 'win32') {
                // Runtime processes are launched as detached process-group leaders, so this
                // also terminates npm/yarn and the actual Node/Python/Java child process.
                process.kill(-child.pid, signal);
            } else {
                child.kill(signal);
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ESRCH') {
                try { child.kill(signal); } catch { /* process already exited */ }
            }
        }
    }

    private markServerRunning(uuid: string, managed: ManagedServer): void {
        if (managed.state !== 'starting') return;
        managed.state = 'running';
        this.emit(uuid, 'status', 'running');
        // State is reported separately; keep the terminal reserved for real process output.
    }

    async startServer(serverId: number): Promise<void> {
        const existingStart = this.startPromises.get(serverId);
        if (existingStart) return existingStart;
        if (this.shuttingDown) throw new Error('Panel is shutting down; new servers cannot be started.');

        const startPromise = this.startServerInternal(serverId);
        this.startPromises.set(serverId, startPromise);
        try {
            await startPromise;
        } finally {
            if (this.startPromises.get(serverId) === startPromise) this.startPromises.delete(serverId);
        }
    }

    private async startServerInternal(serverId: number): Promise<void> {
        const [{ server, envMap }, defaultJavaSetting] = await Promise.all([
            this.loadServerContext(serverId),
            db.queryOne<{ value: string }>(
                "SELECT value FROM settings WHERE `key` = 'settings:java:default_path'"
            ),
        ]);
        if (server.status === 'suspended') {
            throw new Error('Server is suspended and cannot be started.');
        }
        if (server.status === 'installing') {
            throw new Error('Server installation is still in progress.');
        }
        const managed = this.getOrCreateManaged(server.id, server.uuid, server.memory);
        if (managed.process && managed.state !== 'offline') {
            return;
        }

        const serverDir = this.getServerDir(server.uuid);
        const softwareType = String(server.software_type || '').toLowerCase();
        const isGeneric = softwareType === 'nodejs' || softwareType === 'python';
        const vars = {
            ...envMap,
            SERVER_MEMORY: server.memory,
            SERVER_IP: server.primary_ip || '0.0.0.0',
            SERVER_PORT: server.primary_port || 0,
        };
        let executable: string;
        let launchArgs: string[];
        if (isGeneric) {
            if (softwareType === 'nodejs') {
                executable = process.env.NODE_BINARY || 'node';
                const startFile = String(envMap.STARTUP_FILE || 'index.js');
                const packagePath = path.join(serverDir, 'package.json');
                if (!fs.existsSync(packagePath) || !fs.existsSync(path.join(serverDir, 'node_modules'))) await this.installServer(serverId);
                this.ensureYarnCompatibilityShim(serverDir, server, managed);
                const rendered = renderStartupCommand(server.startup || 'npm start', vars);
                launchArgs = parseCommandArgs(rendered);
                if (!launchArgs.length) throw new Error('Startup command is empty.');
                executable = launchArgs.shift()!;
                if (!['node', 'npm', 'npm.cmd', 'pnpm', 'yarn'].includes(path.basename(executable))) throw new Error('Node.js startup must use node, npm, pnpm, or yarn.');
                if (!fs.existsSync(path.join(serverDir, startFile)) && !fs.existsSync(path.join(serverDir, 'package.json'))) {
                    throw new Error(`Startup file not found: ${startFile}`);
                }
            } else {
                executable = process.env.PYTHON_BINARY || 'python3';
                const rendered = renderStartupCommand(server.startup || 'python3 main.py', vars);
                launchArgs = parseCommandArgs(rendered);
                if (!launchArgs.length) throw new Error('Startup command is empty.');
                executable = launchArgs.shift()!;
                if (!['python', 'python3', 'python3.10', 'python3.11', 'python3.12', 'python3.13'].includes(path.basename(executable))) throw new Error('Python startup must use python or python3.');
                const requirementsPath = path.join(serverDir, 'requirements.txt');
                const venvPython = path.join(serverDir, '.venv', 'bin', 'python');
                if (!fs.existsSync(path.join(serverDir, String(envMap.STARTUP_FILE || 'main.py'))) || (fs.existsSync(requirementsPath) && !fs.existsSync(venvPython))) await this.installServer(serverId);
                if (fs.existsSync(venvPython)) executable = venvPython;
            }
        } else {
            let mcVersion = envMap.MINECRAFT_VERSION || 'latest';
            if (mcVersion === 'latest' && fs.existsSync(path.join(serverDir, '.mc-version'))) {
                const detected = fs.readFileSync(path.join(serverDir, '.mc-version'), 'utf8').trim();
                if (detected) mcVersion = detected;
            }
            const jarFile = envMap.SERVER_JARFILE || 'server.jar';
            const javaCheck = await ensureJavaRuntime({
                requestedImage: server.image, mcVersion, overridePath: server.java_path || undefined,
                defaultPath: defaultJavaSetting?.value || config.defaultJavaPath || undefined,
            }, (msg) => this.appendLog(server.uuid, managed, msg, 'daemon message'));
            if (!javaCheck.runtime || !javaCheck.compatible) {
                const errMsg = javaCheck.reason || `Compatible Java (${javaCheck.requiredMajor}+) is required.`;
                this.appendLog(server.uuid, managed, errMsg, 'daemon error');
                throw new Error(errMsg);
            }
            writeServerProperties(serverDir, server.primary_port || 25565, server.name);
            if (!fs.existsSync(path.join(serverDir, 'eula.txt'))) writeEulaFile(serverDir, true);
            const jarPath = path.join(serverDir, jarFile);
            if (!jarFile.startsWith('@') && !fs.existsSync(jarPath)) await this.installServer(serverId);
            executable = javaCheck.runtime.path;
            launchArgs = buildSafeServerJavaArgs(server.startup, vars, Number(server.memory || 0), { disableJline: true });
            this.appendLog(server.uuid, managed, `Starting Minecraft server using ${javaCheck.runtime.path} (Java ${javaCheck.runtime.rawVersion})`, 'daemon message');
        }

        if (this.shuttingDown) {
            throw new Error('Panel is shutting down; server startup was cancelled.');
        }

        // Re-read the database immediately before spawning. This closes the race where an
        // admin suspends a server while its dependency installation is still running.
        const latestServer = await db.queryOne<{ status: string | null }>(
            'SELECT status FROM servers WHERE id = ?',
            [serverId]
        );
        if (!latestServer) throw new Error('Server no longer exists.');
        if (latestServer.status === 'suspended') {
            throw new Error('Server was suspended during startup; launch cancelled.');
        }
        if (latestServer.status === 'installing') {
            throw new Error('Server installation is still in progress; launch cancelled.');
        }

        managed.state = 'starting';
        managed.stopRequested = false;
        managed.startedAt = Date.now();
        this.emit(server.uuid, 'status', 'starting');
        // Each process gets a clean console session so previous-run output is not replayed.
        await this.flushLogFile(managed);
        managed.logs = [];
        await fs.promises.writeFile(path.join(config.paths.logsDir, `server-${server.uuid}.log`), '');

        const child = spawn(executable, launchArgs, {
            cwd: serverDir,
            // Give each server its own process group. This lets stop/restart/shutdown
            // terminate npm -> node and other wrapper/child processes together.
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...envMap,
                PATH: [
                    path.join(serverDir, '.panel-runtime', 'bin'),
                    path.join(serverDir, 'node_modules', '.bin'),
                    process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
                ].join(path.delimiter),
                HOME: serverDir,
                TMPDIR: process.env.TMPDIR || os.tmpdir(),
                USER: process.env.USER || 'ptero',
                SERVER_PORT: String(server.primary_port || envMap.SERVER_PORT || envMap.PORT || 25565),
                PORT: String(server.primary_port || envMap.PORT || envMap.SERVER_PORT || 25565),
                SERVER_IP: String(server.primary_ip || envMap.SERVER_IP || '0.0.0.0'),
                TERM: 'dumb',
                LANG: process.env.LANG || 'C.UTF-8',
                LC_ALL: process.env.LC_ALL || 'C.UTF-8',
            },
        });

        managed.process = child;

        let doneToken = isGeneric ? '\u0000never-match' : ')! For help, type ';
        try {
            const parsedStartup = JSON.parse(server.config_startup || '{}');
            if (parsedStartup.done) doneToken = parsedStartup.done;
        } catch {
            // use default
        }

        let stdoutCarry = '';
        let stderrCarry = '';

        const processLine = (line: string) => {
            if (!line) return;
            this.appendLog(server.uuid, managed, line, 'console output');
            if (managed.state === 'starting' && line.includes(doneToken)) {
                this.markServerRunning(server.uuid, managed);
            }
        };

        const createChunkHandler = (isStderr: boolean) => (chunk: Buffer) => {
            const text = (isStderr ? stderrCarry : stdoutCarry) + chunk.toString('utf8');
            // Treat LF, CRLF, and carriage-return progress output as line boundaries.
            const parts = text.split(/\r\n|\n|\r/);
            const carry = parts.pop() || '';
            if (isStderr) stderrCarry = carry;
            else stdoutCarry = carry;

            for (const line of parts) {
                processLine(line);
            }
        };

        child.stdout?.on('data', createChunkHandler(false));
        child.stderr?.on('data', createChunkHandler(true));

        // Mark running only after the operating system confirms the child process spawned.
        child.once('spawn', () => {
            if (managed.process === child && managed.state === 'starting') {
                this.markServerRunning(server.uuid, managed);
            }
        });

        child.on('error', (err) => {
            this.appendLog(server.uuid, managed, `Process error: ${err.message}`, 'daemon error');
            void this.flushLogFile(managed);
            managed.process = null;
            managed.state = 'offline';
            managed.startedAt = null;
            this.emit(server.uuid, 'status', 'offline');
        });

        child.on('close', (code, signal) => {
            if (stdoutCarry) {
                processLine(stdoutCarry);
                stdoutCarry = '';
            }
            if (stderrCarry) {
                processLine(stderrCarry);
                stderrCarry = '';
            }
            void this.flushLogFile(managed);
            if (managed.stopTimer) {
                clearTimeout(managed.stopTimer);
                managed.stopTimer = null;
            }
            const wasStopRequested = managed.stopRequested || this.shuttingDown;
            managed.process = null;
            managed.state = 'offline';
            managed.startedAt = null;
            managed.stats.cpu_absolute = 0;
            managed.stats.memory_bytes = 0;
            managed.stats.uptime = 0;
            this.emit(server.uuid, 'status', 'offline');
            this.appendLog(
                server.uuid,
                managed,
                `Server process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
                'daemon message'
            );

            // Auto-restart policy
            const policy = server.restart_policy || 'on-failure';
            const shouldRestart = !wasStopRequested && (policy === 'always' || (policy === 'on-failure' && code !== 0));
            if (shouldRestart) {
                const now = Date.now();
                managed.restartTimestamps = managed.restartTimestamps.filter((t) => now - t < 60_000);
                if (managed.restartTimestamps.length < 3) {
                    managed.restartTimestamps.push(now);
                    this.appendLog(server.uuid, managed, 'Auto-restarting server in 3 seconds...', 'daemon message');
                    setTimeout(() => {
                        this.startServer(serverId).catch((e) =>
                            this.appendLog(server.uuid, managed, `Auto-restart failed: ${e.message}`, 'daemon error')
                        );
                    }, 3000);
                } else {
                    this.appendLog(
                        server.uuid,
                        managed,
                        'Crash loop detected (>3 exits in 60s); automatic restart paused.',
                        'daemon error'
                    );
                }
            }
        });
    }

    async stopServer(serverId: number, forceKill = false): Promise<void> {
        const { server } = await this.loadServerContext(serverId);
        const managed = this.servers.get(server.uuid);
        if (!managed || !managed.process) {
            if (managed) {
                managed.state = 'offline';
                this.emit(server.uuid, 'status', 'offline');
            }
            return;
        }

        const child = managed.process;
        managed.stopRequested = true;
        managed.state = 'stopping';
        this.emit(server.uuid, 'status', 'stopping');
        if (managed.stopTimer) {
            clearTimeout(managed.stopTimer);
            managed.stopTimer = null;
        }

        if (forceKill) {
            this.appendLog(server.uuid, managed, 'Force-stopping server process tree...', 'daemon message');
            this.signalProcessTree(child, 'SIGKILL');
            await this.waitForOffline(server.uuid, 5000);
            return;
        }

        const softwareType = String(server.software_type || '').toLowerCase();
        const isGenericApplication = softwareType === 'nodejs' || softwareType === 'python';

        if (isGenericApplication) {
            this.appendLog(server.uuid, managed, 'Sending SIGTERM to application for graceful shutdown...', 'daemon message');
            this.signalProcessTree(child, 'SIGTERM');
            try {
                await this.waitForOffline(server.uuid, 10_000);
                return;
            } catch {
                if (managed.process === child) {
                    this.appendLog(server.uuid, managed, 'Graceful shutdown timed out; sending SIGKILL...', 'daemon message');
                    this.signalProcessTree(child, 'SIGKILL');
                }
                await this.waitForOffline(server.uuid, 5000);
                return;
            }
        }

        const stopCmd = server.config_stop || 'stop';
        try {
            const stdin = child.stdin;
            if (stdin?.writable) stdin.write(stopCmd + '\n');
        } catch {
            // The process may already be closing.
        }

        try {
            await this.waitForOffline(server.uuid, 15_000);
            return;
        } catch {
            if (managed.process === child) {
                this.appendLog(server.uuid, managed, 'Graceful stop timed out; sending SIGTERM...', 'daemon message');
                this.signalProcessTree(child, 'SIGTERM');
            }
        }

        try {
            await this.waitForOffline(server.uuid, 5000);
            return;
        } catch {
            if (managed.process === child) {
                this.appendLog(server.uuid, managed, 'Process did not exit after SIGTERM; sending SIGKILL...', 'daemon message');
                this.signalProcessTree(child, 'SIGKILL');
            }
        }
        await this.waitForOffline(server.uuid, 5000);
    }

    sendCommand(uuid: string, command: string): void {
        const managed = this.servers.get(uuid);
        if (!managed || !managed.process || !managed.process.stdin?.writable) {
            throw new Error('Server is not running');
        }
        const cleanCmd = String(command ?? '').replace(/\r?\n$/, '');
        managed.process.stdin.write(cleanCmd + '\n');
    }

    async stopAllServers(): Promise<void> {
        this.shuttingDown = true;
        // Let any dependency installation/startup in progress observe the shutdown flag
        // before collecting the processes that must be stopped.
        await Promise.allSettled(Array.from(this.startPromises.values()));
        const activeServers = Array.from(this.servers.values()).filter((managed) => Boolean(managed.process));
        await Promise.allSettled(activeServers.map(async (managed) => {
            await this.stopServer(managed.serverId, false);
            try {
                await this.waitForOffline(managed.uuid, 25_000);
            } catch {
                const child = managed.process;
                if (child) {
                    this.appendLog(managed.uuid, managed, 'Shutdown grace period expired; force-stopping the server process group.', 'daemon message');
                    this.signalProcessTree(child, 'SIGKILL');
                    await this.waitForOffline(managed.uuid, 5_000).catch(() => undefined);
                }
            }
        }));
        await Promise.allSettled(Array.from(this.servers.values()).map((managed) => this.flushLogFile(managed)));
    }

    private async sampleAllServers(): Promise<void> {
        if (this.isSampling) return;
        const activeServers = Array.from(this.servers.values()).filter(
            (m) => Boolean(m.process?.pid) && m.state !== 'offline'
        );
        if (activeServers.length === 0) return;

        this.isSampling = true;
        try {
            const [net, procResults] = await Promise.all([
                readHostNetworkBytesAsync(),
                Promise.all(
                    activeServers.map(async (managed) => ({
                        managed,
                        procStats: await readProcessMemoryAndCpuAsync(managed.process!.pid!),
                    }))
                ),
            ]);
            const now = Date.now();

            for (const { managed, procStats } of procResults) {
                if (procStats) {
                    managed.stats.memory_bytes = procStats.rssBytes;
                    if (managed.lastCpuTicks !== null && managed.lastSampleAt !== null) {
                        const dtSec = Math.max(0.1, (now - managed.lastSampleAt) / 1000);
                        const dTicks = Math.max(0, procStats.cpuTicks - managed.lastCpuTicks);
                        // Linux USER_HZ is typically 100 ticks/sec
                        managed.stats.cpu_absolute = Number(((dTicks / 100 / dtSec) * 100).toFixed(2));
                    }
                    managed.lastCpuTicks = procStats.cpuTicks;
                    managed.lastSampleAt = now;
                }
                managed.stats.uptime = managed.startedAt ? now - managed.startedAt : 0;
                managed.stats.network = { rx_bytes: net.rx, tx_bytes: net.tx };
                managed.stats.state = managed.state;
                this.emit(managed.uuid, 'stats', JSON.stringify(managed.stats));
            }
        } finally {
            this.isSampling = false;
        }
    }
}

export const processManager = new ServerProcessManager();
