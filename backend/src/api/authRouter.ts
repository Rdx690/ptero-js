import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { config } from '../config/index';
import { db } from '../database/connection';
import { ensureCsrfCookie, formatApiError, getCookieOptions, sha256Hex } from '../middleware/auth';
import { logActivity } from '../services/activityService';
import { processManager } from '../processes/ServerProcessManager';
import { verifyTotpCode } from '../utils/totp';
import { logger } from '../utils/logger';

const router = Router();

const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
        res.status(429).json(
            formatApiError(429, 'TooManyRequestsHttpException', 'Too many authentication attempts. Please wait a minute.')
        );
    },
});


const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
        res.status(429).type('html').send('Too many registration attempts. Please try again in an hour.');
    },
});

function normalizeBcryptHash(hash: string): string {
    // Laravel stores bcrypt hashes as $2y$10$...; bcryptjs supports $2a$/$2b$
    if (hash.startsWith('$2y$')) {
        return '$2a$' + hash.slice(4);
    }
    return hash;
}

async function createSessionForUser(req: Request, res: Response, userId: number): Promise<void> {
    const sid = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + config.sessionTtlHours * 3600 * 1000);
    const expiresSql = expires.toISOString().slice(0, 19).replace('T', ' ');
    await db.execute(
        'INSERT INTO sessions (id, user_id, ip_address, user_agent, payload, last_activity, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
            sid,
            userId,
            req.ip || null,
            (req.headers['user-agent'] || '').slice(0, 500),
            '{}',
            Math.floor(Date.now() / 1000),
            expiresSql,
        ]
    );
    res.cookie(config.sessionCookieName, sid, getCookieOptions(req, true, config.sessionTtlHours * 3600 * 1000));
}

// In-memory short-lived 2FA checkpoint tokens (5 minute TTL)
const checkpointTokens = new Map<string, { userId: number; expiresAt: number }>();

router.get('/sanctum/csrf-cookie', (req: Request, res: Response) => {
    ensureCsrfCookie(req, res, true);
    res.status(204).end();
});

async function countUsers(): Promise<number> {
    const row = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    return Number(row?.cnt || 0);
}

router.get('/auth/setup', async (req: Request, res: Response) => {
    const totalUsers = await countUsers();
    if (totalUsers > 0) {
        res.redirect(req.user ? '/' : '/auth/login');
        return;
    }
    const csrfToken = ensureCsrfCookie(req, res, true);
    const siteSetting = await db.queryOne<{ value: string }>(
        "SELECT value FROM settings WHERE `key` = 'settings:app:name'"
    );
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.render('setup', {
        csrfToken,
        siteName: siteSetting?.value || config.appName,
        error: '',
        form: {},
    });
});

router.post('/auth/setup', authLimiter, async (req: Request, res: Response) => {
    const totalUsers = await countUsers();
    if (totalUsers > 0) {
        if (req.headers.accept?.includes('application/json')) {
            res.status(403).json(formatApiError(403, 'SetupLockedException', 'Initial administrator setup is already complete.'));
        } else {
            res.redirect('/auth/login');
        }
        return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const nameFirst = String(req.body?.name_first || 'System').trim().slice(0, 64) || 'System';
    const nameLast = String(req.body?.name_last || 'Admin').trim().slice(0, 64) || 'Admin';
    const password = String(req.body?.password || '');
    const passwordConfirmation = String(req.body?.password_confirmation || '');

    const renderSetupError = async (message: string) => {
        const csrfToken = ensureCsrfCookie(req, res);
        const siteSetting = await db.queryOne<{ value: string }>(
            "SELECT value FROM settings WHERE `key` = 'settings:app:name'"
        );
        res.status(422).render('setup', {
            csrfToken,
            siteName: siteSetting?.value || config.appName,
            error: message,
            form: { email, username, name_first: nameFirst, name_last: nameLast },
        });
    };

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 191) {
        await renderSetupError('Please enter a valid email address.');
        return;
    }
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
        await renderSetupError('Username must be 3–32 characters using only letters, numbers, dots, underscores, or hyphens.');
        return;
    }
    if (password.length < 8 || password.length > 128) {
        await renderSetupError('Password must be between 8 and 128 characters.');
        return;
    }
    if (password !== passwordConfirmation) {
        await renderSetupError('Passwords do not match.');
        return;
    }

    const hash = await bcrypt.hash(password, 12);
    const uuid = crypto.randomUUID();

    // Final guard right before insert to prevent concurrent double-setup
    if ((await countUsers()) > 0) {
        res.redirect('/auth/login');
        return;
    }

    const inserted = await db.execute(
        `INSERT INTO users (uuid, username, email, name_first, name_last, password, language, root_admin, gravatar)
         VALUES (?, ?, ?, ?, ?, ?, 'en', 1, 1)`,
        [uuid, username, email, nameFirst, nameLast, hash]
    );
    const newUserId = Number(inserted.insertId || 1);

    // Ensure any pre-seeded servers without a valid owner belong to the new root admin
    await db.execute('UPDATE servers SET owner_id = ? WHERE owner_id NOT IN (SELECT id FROM users)', [newUserId]);

    await createSessionForUser(req, res, newUserId);
    await logActivity({
        event: 'auth:setup-admin',
        ip: req.ip,
        actorId: newUserId,
        subjectType: 'user',
        subjectId: newUserId,
    });

    res.redirect('/');
});


router.get('/auth/register', async (req: Request, res: Response) => {
    if (req.user) {
        res.redirect('/');
        return;
    }
    if ((await countUsers()) === 0) {
        res.redirect('/auth/setup');
        return;
    }
    const csrfToken = ensureCsrfCookie(req, res, true);
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Create account</title><link rel="stylesheet" href="/themes/pterodactyl/css/auth-vfx.css"><style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse at 50% 12%,rgba(124,58,237,.25),transparent 42%),#070510;color:#f5edff;font:15px system-ui;padding:20px}
    main{width:min(460px,100%);background:linear-gradient(145deg,rgba(31,20,49,.97),rgba(12,9,22,.98));border:1px solid rgba(192,132,252,.28);border-radius:20px;padding:26px;box-shadow:0 24px 80px #0008,0 0 35px rgba(147,51,234,.12)}
    h1{margin:0 0 8px;font-size:26px;color:#f5edff;text-align:center}p{color:#c4b5d8;margin:0 0 22px;text-align:center}.brand{display:block;width:150px;max-width:60%;margin:0 auto 12px;filter:drop-shadow(0 0 20px rgba(168,85,247,.3))}.grid{display:grid;gap:13px}
    label{display:grid;gap:6px;color:#cbd5e1;font-size:13px}input,select{width:100%;padding:12px;border:1px solid #40536b;border-radius:9px;background:#100b1b;color:#f5edff;font:inherit;border-color:rgba(192,132,252,.38)}
    button{padding:13px;border:0;border-radius:9px;background:linear-gradient(110deg,#9333ea,#6d28d9 55%,#2563eb);color:white;font-weight:700;font-size:15px;margin-top:8px;box-shadow:0 8px 26px rgba(147,51,234,.25)}
    .error{color:#ffb4b4;background:#572b35;padding:10px;border-radius:8px;margin-bottom:12px}.small{font-size:12px;color:#9eafc4;margin-top:15px}
    a{color:#d8b4fe}
    </style></head><body><main><img class="brand" src="/assets/svgs/vfx-panel-logo.svg" alt="VFX Panel"><h1>Create your account</h1><p>Register and get one free server.</p>
    <form class="grid" method="post" action="/auth/register">
    <input type="hidden" name="_token" value="${csrfToken}">
    <label>Your name<input name="name" required maxlength="64" autocomplete="name"></label>
    <label>Username<input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9._-]+" autocomplete="username"></label>
    <label>Email<input type="email" name="email" required maxlength="191" autocomplete="email"></label>
    <label>Password<input type="password" name="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
    <label>Confirm password<input type="password" name="password_confirmation" required minlength="8" maxlength="128" autocomplete="new-password"></label>
    <label>Server name<input name="server_name" required minlength="3" maxlength="50" pattern="[A-Za-z0-9 _.-]+" placeholder="My Node Bot"></label>
    <label>Runtime<select name="runtime" required><option value="nodejs">Node.js</option><option value="python">Python</option></select></label>
    <button type="submit">Create account & free server</button></form>
    <div class="small">Free plan: 1 server · 2 GB RAM · 5 GB disk · 180% CPU</div><div class="small">Already registered? <a href="/auth/login">Sign in</a></div>
    </main></body></html>`);
});

router.post('/auth/register', registerLimiter, async (req: Request, res: Response) => {
    if (req.user) {
        res.redirect('/');
        return;
    }
    if ((await countUsers()) === 0) {
        res.redirect('/auth/setup');
        return;
    }
    const name = String(req.body?.name || '').trim().slice(0, 64);
    const username = String(req.body?.username || '').trim().toLowerCase();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const confirmation = String(req.body?.password_confirmation || '');
    const serverName = String(req.body?.server_name || '').trim();
    const runtime = String(req.body?.runtime || 'nodejs').toLowerCase();

    const fail = (message: string, status = 400) => {
        res.status(status).type('html').send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;background:#101827;color:#fff;padding:28px"><h2>Registration failed</h2><p>${message.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!) )}</p><a style="color:#80b5ff" href="/auth/register">Try again</a></body>`);
    };

    if (!name || !/^[a-z0-9._-]{3,32}$/.test(username) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 191 ||
        password.length < 8 || password.length > 128 || password !== confirmation ||
        !/^[A-Za-z0-9 _.-]{3,50}$/.test(serverName) || !['nodejs', 'python'].includes(runtime)) {
        fail('Check your name, username, email, password, server name and runtime. Password must be at least 8 characters.');
        return;
    }

    const duplicate = await db.queryOne<any>('SELECT id FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?', [email, username]);
    if (duplicate) {
        fail('That email or username is already registered.', 409);
        return;
    }
    // Verify that this single-node panel can actually provision the requested runtime before creating an account.
    const node = await db.queryOne<any>('SELECT * FROM nodes WHERE id = 1');
    const egg = await db.queryOne<any>("SELECT * FROM eggs WHERE software_type = ? ORDER BY id ASC LIMIT 1", [runtime]);
    const allocation = await db.queryOne<any>('SELECT * FROM allocations WHERE node_id = 1 AND server_id IS NULL ORDER BY port ASC LIMIT 1');
    if (!node || !egg || !allocation) {
        fail(!egg ? `No ${runtime === 'nodejs' ? 'Node.js' : 'Python'} egg is configured by the administrator.` : 'No free server allocation is available. Please contact the administrator.');
        return;
    }

    const existing = await db.queryOne<any>('SELECT id FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?', [email, username]);
    if (existing) {
        fail('That email or username is already registered.', 409);
        return;
    }

    const hash = await bcrypt.hash(password, 12);
    const userResult = await db.execute(
        `INSERT INTO users (uuid, username, email, name_first, name_last, password, language, root_admin, gravatar)
         VALUES (?, ?, ?, ?, ?, ?, 'en', 0, 1)`,
        [crypto.randomUUID(), username, email, name, name, hash]
    );
    const userId = Number(userResult.insertId);
    if (!userId) {
        fail('Could not create the user account. Please try again.', 500);
        return;
    }

    const uuid = crypto.randomUUID();
    const uuidShort = uuid.split('-')[0];
    let serverId = 0;
    try {
        const created = await db.execute(
            `INSERT INTO servers (
                uuid, uuidShort, node_id, name, description, status, skip_scripts, owner_id,
                memory, swap, disk, io, cpu, oom_disabled, allocation_id, nest_id, egg_id,
                startup, image, allocation_limit, database_limit, backup_limit, installed_at
            ) VALUES (?, ?, 1, ?, ?, 'installing', 0, ?, 2048, 0, 5120, 500, 180, 0, ?, ?, ?, ?, ?, 1, 0, 0, NULL)`,
            [uuid, uuidShort, serverName, 'Free registration server', userId, allocation.id, egg.nest_id, egg.id, egg.startup,
             runtime === 'python' ? 'python:3.12' : 'node:22']
        );
        serverId = Number(created.insertId);
        if (!serverId) throw new Error('Server record could not be created.');
        const claimed = await db.execute('UPDATE allocations SET server_id = ? WHERE id = ? AND server_id IS NULL', [serverId, allocation.id]);
        if (claimed.affectedRows !== 1) throw new Error('The selected allocation was claimed by another registration. Please try again.');
        const variables = await db.query<any>('SELECT * FROM egg_variables WHERE egg_id = ?', [egg.id]);
        for (const variable of variables) {
            await db.execute('INSERT INTO server_variables (server_id, variable_id, variable_value) VALUES (?, ?, ?)',
                [serverId, variable.id, variable.default_value]);
        }
        fs.mkdirSync(path.join(config.paths.serversDir, uuid), { recursive: true });
    } catch (error) {
        if (serverId) {
            await db.execute('UPDATE allocations SET server_id = NULL WHERE server_id = ?', [serverId]).catch(() => {});
            await db.execute('DELETE FROM server_variables WHERE server_id = ?', [serverId]).catch(() => {});
            await db.execute('DELETE FROM servers WHERE id = ?', [serverId]).catch(() => {});
        }
        await db.execute('DELETE FROM users WHERE id = ?', [userId]).catch(() => {});
        fail(`Server provisioning failed: ${(error as Error).message}`, 500);
        return;
    }

    await createSessionForUser(req, res, userId);
    await logActivity({ event: 'auth:register', ip: req.ip, actorId: userId, subjectType: 'server', subjectId: serverId });
    processManager.installServer(serverId).catch((error) => {
        logger.error('Free registration server installation failed', { serverId, error: String(error) });
    });
    res.redirect('/');
});

router.post('/auth/login', authLimiter, async (req: Request, res: Response) => {
    const identifier = String(req.body?.user || req.body?.username || req.body?.email || '').trim();
    const password = String(req.body?.password || '');

    if (!identifier || !password) {
        res.status(422).json(formatApiError(422, 'ValidationException', 'A username/email and password are required.'));
        return;
    }

    const user = await db.queryOne<any>('SELECT * FROM users WHERE LOWER(username) = ? OR LOWER(email) = ?', [
        identifier.toLowerCase(),
        identifier.toLowerCase(),
    ]);

    if (!user || !(await bcrypt.compare(password, normalizeBcryptHash(user.password)))) {
        await logActivity({
            event: 'auth:fail',
            ip: req.ip,
            properties: { identifier },
        });
        res.status(400).json(
            formatApiError(400, 'InvalidCredentialsException', 'These credentials do not match our records.')
        );
        return;
    }

    if (user.use_totp && user.totp_secret) {
        const token = crypto.randomBytes(24).toString('hex');
        checkpointTokens.set(token, { userId: user.id, expiresAt: Date.now() + 5 * 60 * 1000 });
        res.json({
            data: {
                complete: false,
                confirmation_token: token,
            },
        });
        return;
    }

    await createSessionForUser(req, res, user.id);
    await logActivity({
        event: 'auth:success',
        ip: req.ip,
        actorId: user.id,
        subjectType: 'user',
        subjectId: user.id,
    });

    res.json({
        data: {
            complete: true,
            intended: '/',
        },
    });
});

router.post('/auth/login/checkpoint', authLimiter, async (req: Request, res: Response) => {
    const token = String(req.body?.confirmation_token || '');
    const authCode = String(req.body?.authentication_code || '').trim();
    const recoveryToken = String(req.body?.recovery_token || '').trim();

    const pending = checkpointTokens.get(token);
    if (!pending || pending.expiresAt < Date.now()) {
        checkpointTokens.delete(token);
        res.status(400).json(
            formatApiError(400, 'InvalidTwoFactorTokenException', 'The authentication token has expired. Please log in again.')
        );
        return;
    }

    const user = await db.queryOne<any>('SELECT * FROM users WHERE id = ?', [pending.userId]);
    if (!user) {
        res.status(400).json(formatApiError(400, 'InvalidCredentialsException', 'Account not found.'));
        return;
    }

    let valid = false;
    if (recoveryToken) {
        const rec = await db.queryOne<{ id: number; token: string }>(
            'SELECT id, token FROM user_recovery_tokens WHERE user_id = ?',
            [user.id]
        );
        const allRecs = await db.query<{ id: number; token: string }>(
            'SELECT id, token FROM user_recovery_tokens WHERE user_id = ?',
            [user.id]
        );
        const hashed = sha256Hex(recoveryToken);
        const matched = allRecs.find((r) => r.token === hashed || r.token === recoveryToken);
        if (matched) {
            valid = true;
            await db.execute('DELETE FROM user_recovery_tokens WHERE id = ?', [matched.id]);
        } else if (rec && rec.token === hashed) {
            valid = true;
        }
    } else if (authCode && user.totp_secret) {
        valid = verifyTotpCode(user.totp_secret, authCode, 1);
    }

    if (!valid) {
        res.status(400).json(
            formatApiError(400, 'TwoFactorAuthenticationTokenInvalid', 'The two-factor authentication token is invalid.')
        );
        return;
    }

    checkpointTokens.delete(token);
    await createSessionForUser(req, res, user.id);
    await db.execute('UPDATE users SET totp_authenticated_at = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
    await logActivity({
        event: 'auth:checkpoint',
        ip: req.ip,
        actorId: user.id,
        subjectType: 'user',
        subjectId: user.id,
    });

    res.json({
        data: {
            complete: true,
            intended: '/',
        },
    });
});

router.post('/auth/password', authLimiter, async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim();
    if (!email) {
        res.status(422).json(formatApiError(422, 'ValidationException', 'Email address is required.'));
        return;
    }

    const user = await db.queryOne<any>('SELECT id, email FROM users WHERE email = ?', [email]);
    if (user) {
        const rawToken = crypto.randomBytes(24).toString('hex');
        await db.execute('DELETE FROM password_resets WHERE email = ?', [user.email]);
        await db.execute('INSERT INTO password_resets (email, token) VALUES (?, ?)', [
            user.email,
            sha256Hex(rawToken),
        ]);
        await logActivity({
            event: 'auth:reset-password',
            ip: req.ip,
            actorId: user.id,
            subjectType: 'user',
            subjectId: user.id,
        });
    }

    res.json({
        status: 'We have e-mailed your password reset link!',
    });
});

router.post('/auth/password/reset', authLimiter, async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim();
    const token = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');
    const passwordConfirmation = String(req.body?.password_confirmation || '');

    if (!email || !token || password.length < 8 || password !== passwordConfirmation) {
        res.status(422).json(
            formatApiError(422, 'ValidationException', 'Valid email, reset token, and matching password (min 8 chars) are required.')
        );
        return;
    }

    const resetRow = await db.queryOne<{ id: number; token: string }>(
        'SELECT id, token FROM password_resets WHERE email = ?',
        [email]
    );
    if (!resetRow || resetRow.token !== sha256Hex(token)) {
        res.status(400).json(formatApiError(400, 'InvalidTokenException', 'This password reset token is invalid.'));
        return;
    }

    const user = await db.queryOne<any>('SELECT id FROM users WHERE email = ?', [email]);
    if (!user) {
        res.status(400).json(formatApiError(400, 'NotFoundHttpException', 'User account not found.'));
        return;
    }

    const hash = await bcrypt.hash(password, 10);
    await db.execute('UPDATE users SET password = ? WHERE id = ?', [hash, user.id]);
    await db.execute('DELETE FROM password_resets WHERE email = ?', [email]);
    await createSessionForUser(req, res, user.id);

    res.json({
        redirect_to: '/',
        send_to_login: false,
    });
});

router.post('/auth/logout', async (req: Request, res: Response) => {
    const sid = req.cookies?.[config.sessionCookieName];
    if (sid) {
        await db.execute('DELETE FROM sessions WHERE id = ?', [sid]);
    }
    res.clearCookie(config.sessionCookieName, getCookieOptions(req, true));
    res.status(204).end();
});

export default router;
