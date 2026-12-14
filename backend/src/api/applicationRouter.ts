import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { db } from '../database/connection';
import { formatApiError, requireAdmin } from '../middleware/auth';
import { processManager } from '../processes/ServerProcessManager';
import { paginateList, toIso } from './transformers';

const router = Router();
router.use('/api/application', requireAdmin);

router.get('/api/application/users', async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 50)));
    const offset = (page - 1) * perPage;

    const totalRow = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    const rows = await db.query<any>('SELECT * FROM users ORDER BY id ASC LIMIT ? OFFSET ?', [perPage, offset]);

    const items = rows.map((u) => ({
        object: 'user',
        attributes: {
            id: u.id,
            external_id: u.external_id || null,
            uuid: u.uuid,
            username: u.username,
            email: u.email,
            first_name: u.name_first,
            last_name: u.name_last,
            language: u.language,
            root_admin: Boolean(u.root_admin),
            '2fa': Boolean(u.use_totp),
            created_at: toIso(u.created_at),
            updated_at: toIso(u.updated_at),
        },
    }));

    res.json(paginateList(items, totalRow?.cnt || 0, page, perPage));
});

router.post('/api/application/users', async (req: Request, res: Response) => {
    const { email, username, first_name, last_name, password, root_admin } = req.body || {};
    if (!email || !username || !first_name || !last_name) {
        res.status(422).json(formatApiError(422, 'ValidationException', 'email, username, first_name, and last_name are required.'));
        return;
    }

    const hash = await bcrypt.hash(password || crypto.randomBytes(16).toString('hex'), 10);
    const uuid = crypto.randomUUID();
    const result = await db.execute(
        `INSERT INTO users (uuid, username, email, name_first, name_last, password, language, root_admin, gravatar)
         VALUES (?, ?, ?, ?, ?, ?, 'en', ?, 1)`,
        [uuid, String(username).toLowerCase(), email, first_name, last_name, hash, root_admin ? 1 : 0]
    );
    const u = await db.queryOne<any>('SELECT * FROM users WHERE id = ?', [result.insertId]);
    res.status(201).json({
        object: 'user',
        attributes: {
            id: u.id,
            uuid: u.uuid,
            username: u.username,
            email: u.email,
            first_name: u.name_first,
            last_name: u.name_last,
            root_admin: Boolean(u.root_admin),
            created_at: toIso(u.created_at),
        },
    });
});

router.get('/api/application/servers', async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 50)));
    const offset = (page - 1) * perPage;

    const totalRow = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM servers');
    const rows = await db.query<any>('SELECT * FROM servers ORDER BY id ASC LIMIT ? OFFSET ?', [perPage, offset]);

    const items = rows.map((s) => ({
        object: 'server',
        attributes: {
            id: s.id,
            external_id: s.external_id || null,
            uuid: s.uuid,
            identifier: s.uuidShort,
            name: s.name,
            description: s.description || '',
            suspended: s.status === 'suspended',
            limits: { memory: s.memory, swap: s.swap, disk: s.disk, io: s.io, cpu: s.cpu },
            feature_limits: { databases: s.database_limit, allocations: s.allocation_limit, backups: s.backup_limit },
            user: s.owner_id,
            node: s.node_id,
            allocation: s.allocation_id,
            nest: s.nest_id,
            egg: s.egg_id,
            created_at: toIso(s.created_at),
        },
    }));

    res.json(paginateList(items, totalRow?.cnt || 0, page, perPage));
});

router.get('/api/application/nodes', async (_req: Request, res: Response) => {
    const nodes = await db.query<any>('SELECT * FROM nodes WHERE id = 1');
    const items = nodes.map((n) => ({
        object: 'node',
        attributes: {
            id: n.id,
            uuid: n.uuid,
            public: Boolean(n.public),
            name: n.name,
            description: n.description,
            location_id: n.location_id,
            fqdn: n.fqdn,
            scheme: n.scheme,
            memory: n.memory,
            disk: n.disk,
            single_node_mode: true,
        },
    }));
    res.json(paginateList(items, items.length, 1, 50));
});

// Read-only Application API resources used by Pterodactyl-compatible provisioning bots.
router.get('/api/application/locations', async (_req: Request, res: Response) => {
    const rows = await db.query<any>('SELECT id, short, long FROM locations ORDER BY id ASC');
    const items = rows.map((row) => ({ object: 'location', attributes: { id: row.id, short: row.short, long: row.long } }));
    res.json(paginateList(items, items.length, 1, 100));
});

router.get('/api/application/nests', async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 50)));
    const offset = (page - 1) * perPage;
    const total = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM nests');
    const rows = await db.query<any>('SELECT id, uuid, author, name, description FROM nests ORDER BY id ASC LIMIT ? OFFSET ?', [perPage, offset]);
    const items = rows.map((row) => ({ object: 'nest', attributes: row }));
    res.json(paginateList(items, total?.cnt || 0, page, perPage));
});

router.get('/api/application/nests/:nestId/eggs', async (req: Request, res: Response) => {
    const nestId = Number(req.params.nestId);
    if (!Number.isSafeInteger(nestId) || nestId < 1) {
        res.status(422).json(formatApiError(422, 'ValidationException', 'Invalid nest ID.'));
        return;
    }
    const rows = await db.query<any>('SELECT * FROM eggs WHERE nest_id = ? ORDER BY id ASC', [nestId]);
    const includeVariables = String(req.query.include || '').split(',').includes('variables');
    const items = await Promise.all(rows.map(async (egg) => {
        let variables: any[] = [];
        if (includeVariables) {
            variables = await db.query<any>(
                'SELECT id, name, description, env_variable, default_value, user_viewable, user_editable, rules FROM egg_variables WHERE egg_id = ? ORDER BY id ASC',
                [egg.id]
            );
        }
        let dockerImages: any = egg.docker_images;
        try { dockerImages = JSON.parse(egg.docker_images || '{}'); } catch { /* retain stored value */ }
        return {
            object: 'egg',
            attributes: {
                id: egg.id, uuid: egg.uuid, nest: egg.nest_id, author: egg.author, name: egg.name,
                description: egg.description, features: egg.features ? String(egg.features).split(',').filter(Boolean) : [],
                docker_image: typeof dockerImages === 'string' ? dockerImages : (Object.values(dockerImages || {})[0] || ''),
                docker_images: dockerImages, startup: egg.startup,
                config: { files: egg.config_files || '{}', startup: egg.config_startup || '{}', logs: egg.config_logs || '{}' },
                script: { privileged: false, install: egg.script_install || null },
                relationships: includeVariables ? { variables: { object: 'list', data: variables.map((v) => ({ object: 'egg_variable', attributes: v })) } } : undefined,
            },
        };
    }));
    res.json(paginateList(items, items.length, 1, 100));
});

router.get('/api/application/users/:id', async (req: Request, res: Response) => {
    const user = await db.queryOne<any>('SELECT * FROM users WHERE id = ?', [req.params.id]);
    if (!user) {
        res.status(404).json(formatApiError(404, 'NotFoundHttpException', 'User not found.'));
        return;
    }
    res.json({ object: 'user', attributes: {
        id: user.id, external_id: user.external_id || null, uuid: user.uuid, username: user.username,
        email: user.email, first_name: user.name_first, last_name: user.name_last, language: user.language,
        root_admin: Boolean(user.root_admin), '2fa': Boolean(user.use_totp),
        created_at: toIso(user.created_at), updated_at: toIso(user.updated_at),
    }});
});

router.get('/api/application/servers/:id', async (req: Request, res: Response) => {
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE id = ?', [req.params.id]);
    if (!server) {
        res.status(404).json(formatApiError(404, 'NotFoundHttpException', 'Server not found.'));
        return;
    }
    res.json({ object: 'server', attributes: {
        id: server.id, external_id: server.external_id || null, uuid: server.uuid, identifier: server.uuidShort,
        name: server.name, description: server.description || '', suspended: server.status === 'suspended',
        limits: { memory: server.memory, swap: server.swap, disk: server.disk, io: server.io, cpu: server.cpu },
        feature_limits: { databases: server.database_limit, allocations: server.allocation_limit, backups: server.backup_limit },
        user: server.owner_id, node: server.node_id, allocation: server.allocation_id, nest: server.nest_id,
        egg: server.egg_id, created_at: toIso(server.created_at),
    }});
});

router.post('/api/application/nodes', (_req: Request, res: Response) => {
    res.status(403).json(
        formatApiError(403, 'SingleNodeModeException', 'Multiple nodes are disabled in Single-Node Mode.')
    );
});

router.post('/api/application/servers/:id/suspend', async (req: Request, res: Response) => {
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE id = ?', [req.params.id]);
    if (!server) {
        res.status(404).json(formatApiError(404, 'NotFoundHttpException', 'Server not found.'));
        return;
    }
    await processManager.stopServer(server.id, true);
    await db.execute("UPDATE servers SET status = 'suspended' WHERE id = ?", [server.id]);
    res.status(204).end();
});

router.post('/api/application/servers/:id/unsuspend', async (req: Request, res: Response) => {
    await db.execute('UPDATE servers SET status = NULL WHERE id = ?', [req.params.id]);
    res.status(204).end();
});

export default router;
