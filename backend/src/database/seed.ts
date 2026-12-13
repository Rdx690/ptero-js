import crypto from 'node:crypto';
import { config } from '../config/index';
import { db } from './connection';

export interface EggSeedDefinition {
    name: string;
    softwareType: string;
    description: string;
    startup: string;
    dockerImages: Record<string, string>;
    configFiles: Record<string, unknown>;
    configStartup: Record<string, unknown>;
    configStop: string;
    variables: Array<{
        name: string;
        description: string;
        env_variable: string;
        default_value: string;
        user_viewable: boolean;
        user_editable: boolean;
        rules: string;
    }>;
}

const GENERIC_EGGS: EggSeedDefinition[] = [
    {
        name: 'Node.js Generic', softwareType: 'nodejs',
        description: 'Run any Node.js application from your server files with npm or a custom entrypoint.',
        startup: 'npm start', dockerImages: { 'Node.js 22': 'node:22', 'Node.js 20': 'node:20' },
        configFiles: {}, configStartup: {}, configStop: 'stop',
        variables: [
            { name: 'Startup File', description: 'Node.js entrypoint used by the default npm start script.', env_variable: 'STARTUP_FILE', default_value: 'index.js', user_viewable: true, user_editable: true, rules: 'required|string|max:128' },
        ],
    },
    {
        name: 'Python Generic', softwareType: 'python',
        description: 'Run a Python application from your server files using Python 3.',
        startup: 'python3 main.py', dockerImages: { 'Python 3.12': 'python:3.12', 'Python 3.11': 'python:3.11' },
        configFiles: {}, configStartup: {}, configStop: 'stop',
        variables: [
            { name: 'Startup File', description: 'Python file executed when the server starts.', env_variable: 'STARTUP_FILE', default_value: 'main.py', user_viewable: true, user_editable: true, rules: 'required|string|max:128' },
        ],
    },
];

export async function runSeeders(): Promise<void> {
    await db.init();

    // 1. Ensure default location exists
    let location = await db.queryOne<{ id: number }>('SELECT id FROM locations WHERE id = 1');
    if (!location) {
        await db.execute('INSERT INTO locations (short, `long`) VALUES (?, ?)', [
            'local',
            'Single-Node Local Environment',
        ]);
        location = await db.queryOne<{ id: number }>('SELECT id FROM locations ORDER BY id ASC LIMIT 1');
    }

    // 2. Ensure single local node (id = 1) exists
    const node = await db.queryOne<{ id: number }>('SELECT id FROM nodes WHERE id = 1');
    if (!node && location) {
        await db.execute(
            `INSERT INTO nodes (
                uuid, public, name, description, location_id, fqdn, scheme, behind_proxy,
                maintenance_mode, memory, memory_overallocate, disk, disk_overallocate,
                upload_size, daemon_token_id, daemon_token, daemonListen, daemonSFTP, daemonBase
            ) VALUES (?, 1, ?, ?, ?, ?, 'http', 0, 0, ?, 0, ?, 0, 100, ?, ?, ?, 2022, ?)`,
            [
                crypto.randomUUID(),
                config.localNode.name,
                'Built-in single-node generic application engine',
                location.id,
                config.localNode.fqdn,
                config.localNode.memoryMb,
                config.localNode.diskMb,
                crypto.randomBytes(8).toString('hex'),
                crypto.randomBytes(32).toString('hex'),
                config.port,
                config.paths.serversDir,
            ]
        );
    }

    // 3. Seed a small range of generic application ports if none exist
    const allocCount = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM allocations');
    if (!allocCount || allocCount.cnt === 0) {
        for (let port = 3000; port <= 3010; port++) {
            await db.execute('INSERT INTO allocations (node_id, ip, port, notes) VALUES (1, ?, ?, ?)', [
                '0.0.0.0',
                port,
                port === 3000 ? 'Default application port' : null,
            ]);
        }
    }

    // 4. Seed Generic Applications Nest & Eggs
    let nest = await db.queryOne<{ id: number }>('SELECT id FROM nests WHERE name = ?', ['Generic Applications']);
    if (!nest) {
        const res = await db.execute('INSERT INTO nests (uuid, author, name, description) VALUES (?, ?, ?, ?)', [
            crypto.randomUUID(),
            'support@pterodactyl.io',
            'Generic Applications',
            'Generic Node.js and Python application servers.',
        ]);
        nest = { id: res.insertId };
    }

    for (const def of GENERIC_EGGS) {
        const existingEgg = await db.queryOne<{ id: number; docker_images: string }>(
            'SELECT id, docker_images FROM eggs WHERE nest_id = ? AND software_type = ?',
            [nest.id, def.softwareType]
        );
        if (existingEgg) {
            try {
                const parsed = JSON.parse(existingEgg.docker_images || '{}') as Record<string, string>;
                let updated = false;
                for (const [label, image] of Object.entries(def.dockerImages)) {
                    if (!(label in parsed)) {
                        parsed[label] = image;
                        updated = true;
                    }
                }
                if (updated) {
                    await db.execute('UPDATE eggs SET docker_images = ? WHERE id = ?', [
                        JSON.stringify(parsed),
                        existingEgg.id,
                    ]);
                }
            } catch {
                // ignore malformed custom docker_images JSON
            }
        } else {
            const eggRes = await db.execute(
                `INSERT INTO eggs (
                    uuid, nest_id, author, name, description, features, docker_images,
                    file_denylist, startup, config_files, config_startup, config_logs, config_stop, software_type
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    crypto.randomUUID(),
                    nest.id,
                    'parker@pterodactyl.io',
                    def.name,
                    def.description,
                    JSON.stringify([]),
                    JSON.stringify(def.dockerImages),
                    JSON.stringify([]),
                    def.startup,
                    JSON.stringify(def.configFiles),
                    JSON.stringify(def.configStartup),
                    JSON.stringify({}),
                    def.configStop,
                    def.softwareType,
                ]
            );
            for (const v of def.variables) {
                await db.execute(
                    `INSERT INTO egg_variables (
                        egg_id, name, description, env_variable, default_value, user_viewable, user_editable, rules
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        eggRes.insertId,
                        v.name,
                        v.description,
                        v.env_variable,
                        v.default_value,
                        v.user_viewable ? 1 : 0,
                        v.user_editable ? 1 : 0,
                        v.rules,
                    ]
                );
            }
        }
    }

    // 5. Seed default settings
    const defaultSettings: Record<string, string> = {
        'settings:app:name': config.appName,
        'settings:app:locale': 'en',
        'settings:pterodactyl:auth:2fa_required': '0',
        'settings:pterodactyl:mail:mailers:smtp:host': '',
        'settings:pterodactyl:mail:mailers:smtp:port': '587',
        'settings:pterodactyl:mail:from:address': 'no-reply@pterodactyl.local',
        'settings:pterodactyl:mail:from:name': config.appName,
        'settings:java:default_path': config.defaultJavaPath || '',
        'settings:playit:enabled': '0',
    };
    for (const [k, v] of Object.entries(defaultSettings)) {
        const exists = await db.queryOne<{ id: number }>('SELECT id FROM settings WHERE `key` = ?', [k]);
        if (!exists) {
            await db.execute('INSERT INTO settings (`key`, value) VALUES (?, ?)', [k, v]);
        }
    }
}
