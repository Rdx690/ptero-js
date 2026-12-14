import http from 'node:http';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import adminRouter from './backend/src/api/adminRouter';
import applicationRouter from './backend/src/api/applicationRouter';
import authRouter from './backend/src/api/authRouter';
import clientRouter from './backend/src/api/clientRouter';
import daemonRouter from './backend/src/api/daemonRouter';
import spaRouter from './backend/src/api/spaRouter';
import { config } from './backend/src/config/index';
import { db } from './backend/src/database/connection';
import { runMigrations } from './backend/src/database/migrate';
import { runSeeders } from './backend/src/database/seed';
import { attachSessionUser, csrfProtection } from './backend/src/middleware/auth';
import { processManager } from './backend/src/processes/ServerProcessManager';
import { startScheduler, stopScheduler } from './backend/src/scheduler/schedulerEngine';
import { browserManager } from './backend/src/services/browserManager';
import { playitManager } from './backend/src/services/playitManager';
import { logger } from './backend/src/utils/logger';
import { attachWebSocketServer } from './backend/src/websocket/wsServer';

async function bootstrap() {
    await db.init();
    await runMigrations();
    await runSeeders();

    const app = express();
    app.set('trust proxy', 1);
    app.set('view engine', 'ejs');
    app.set('views', config.paths.viewsDir);

    app.use(
        helmet({
            contentSecurityPolicy: false,
            crossOriginEmbedderPolicy: false,
            frameguard: false,
        })
    );

    app.use(cookieParser());
    app.use(express.json({ limit: '50mb' }));
    app.use(express.text({ type: 'text/plain', limit: '50mb' }));
    app.use(express.urlencoded({ extended: true, limit: '50mb' }));

    // Serve active theme's compiled frontend /assets/* bundle (e.g. official NookTheme) before default Pterodactyl assets
    app.use('/assets', async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            next();
            return;
        }
        try {
            const relAsset = decodeURIComponent(req.path || '').replace(/^\/+/, '');
            if (!relAsset) {
                next();
                return;
            }
            const resolved = await browserManager.resolveActiveThemePublicAsset(relAsset);
            if (!resolved) {
                next();
                return;
            }
            res.setHeader('Content-Type', resolved.contentType);
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.sendFile(resolved.filePath);
        } catch {
            next();
        }
    });

    // Serve original Pterodactyl static assets; revalidate JS/CSS via ETag while caching fonts/images long-term
    app.use(
        express.static(config.paths.frontendPublicDir, {
            etag: true,
            lastModified: true,
            index: false,
            setHeaders: (res, filePath) => {
                if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
                    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
                } else if (/\.(woff2?|ttf|eot|svg|png|jpe?g|ico|gif)$/i.test(filePath)) {
                    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
                }
            },
        })
    );

    // Serve allowlisted installed theme CSS/JS assets with strict path confinement
    app.get('/theme-assets/:themeId/:file', (req, res) => {
        const resolved = browserManager.resolveInstalledAssetPath(
            String(req.params.themeId || ''),
            String(req.params.file || '')
        );
        if (!resolved) {
            res.status(404).end();
            return;
        }
        res.setHeader('Content-Type', resolved.contentType);
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.sendFile(resolved.filePath);
    });

    app.get('/healthz', async (_req, res) => {
        try {
            await db.query('SELECT 1');
            res.json({ ok: true, mode: 'single-node', db: db.getDriver(), version: config.appVersion });
        } catch (err) {
            res.status(500).json({ ok: false, error: (err as Error).message });
        }
    });

    app.use(attachSessionUser);
    app.use(csrfProtection);

    app.use(authRouter);
    app.use('/api/client', clientRouter);
    app.use(applicationRouter);
    app.use(daemonRouter);
    app.use('/admin', adminRouter);
    app.use(spaRouter);

    const httpServer = http.createServer(app);
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 60000;
    const wsServer = attachWebSocketServer(httpServer);

    processManager.startMonitor();
    startScheduler();

    httpServer.listen(config.port, '0.0.0.0', () => {
        logger.info(`Pterodactyl Node.js Panel listening on http://0.0.0.0:${config.port}`, {
            db: db.getDriver(),
            singleNodeMode: config.singleNodeMode,
        });
    });

    let shutdownStarted = false;
    const shutdown = async () => {
        if (shutdownStarted) return;
        shutdownStarted = true;
        logger.info('Graceful shutdown initiated...');
        stopScheduler();
        processManager.stopMonitor();

        // Close upgraded console sockets so the HTTP/WebSocket server can drain cleanly.
        for (const client of wsServer.clients) client.terminate();
        await new Promise<void>((resolve) => wsServer.close(() => resolve()));

        await processManager.stopAllServers();
        await playitManager.stopAllFallbackProcesses();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await db.close();
        process.exit(0);
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
    logger.error('Fatal startup error', { err: (err as Error).stack || String(err) });
    process.exit(1);
});
