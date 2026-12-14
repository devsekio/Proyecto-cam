import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { ensureLocalCerts, getRootDir } from './certs.js';
import { getNetworkInterfacesWithQR } from './network.js';
import { SignalingHub } from './signaling.js';
import { StreamRelay } from './streamRelay.js';
import { VirtualCamManager } from './virtualCam.js';
const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const ROOT_DIR = getRootDir();
const DIST_WEB_DIR = path.join(ROOT_DIR, 'dist', 'web');
const IS_DEV_FLAG = process.argv.includes('--dev');
const USE_PROD_STATIC = !IS_DEV_FLAG &&
    (process.env.NODE_ENV === 'production' || fs.existsSync(path.join(DIST_WEB_DIR, 'index.html')));
function isLocalRequest(req) {
    const remote = req.socket?.remoteAddress || '';
    return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}
function listenDualStack(server, port) {
    return new Promise((resolve, reject) => {
        const onError = (err) => {
            if (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL') {
                server.once('error', reject);
                server.listen(port, '0.0.0.0', () => {
                    server.off('error', reject);
                    resolve();
                });
                return;
            }
            reject(err);
        };
        server.once('error', onError);
        server.listen(port, () => {
            server.off('error', onError);
            resolve();
        });
    });
}
async function start() {
    let certBundle = ensureLocalCerts(false);
    const app = express();
    app.use(express.json());
    app.get('/api/health', (_req, res) => {
        res.json({
            ok: true,
            mode: USE_PROD_STATIC ? 'production' : 'development',
            httpPort: HTTP_PORT,
            httpsPort: HTTPS_PORT,
            certMode: certBundle.mode,
        });
    });
    app.get('/api/network', async (req, res) => {
        if (!isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        try {
            const interfaces = await getNetworkInterfacesWithQR(HTTPS_PORT);
            const payload = {
                httpPort: HTTP_PORT,
                httpsPort: HTTPS_PORT,
                obsUrl: `http://localhost:${HTTP_PORT}/obs`,
                controlUrl: `http://localhost:${HTTP_PORT}/control`,
                certDownloadPath: '/cert/ca.crt',
                certMode: certBundle.mode,
                interfaces,
            };
            res.json(payload);
        }
        catch (err) {
            res.status(500).json({ error: String(err) });
        }
    });
    app.get('/cert/ca.crt', (_req, res) => {
        if (!certBundle.caCertPath || !fs.existsSync(certBundle.caCertPath)) {
            res.status(404).send('Local CA certificate not found.');
            return;
        }
        res.setHeader('Content-Type', 'application/x-x509-ca-cert');
        res.setHeader('Content-Disposition', 'attachment; filename="proyecto-cam-ca.crt"');
        res.sendFile(certBundle.caCertPath);
    });
    const httpServer = http.createServer(app);
    const httpsServer = https.createServer({
        key: certBundle.key,
        cert: certBundle.cert,
    }, app);
    // Live certificate refresh when a new network interface (e.g. iPhone USB cable) is plugged in
    app.post('/api/certs/refresh', async (req, res) => {
        if (!isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        try {
            certBundle = ensureLocalCerts(false);
            if (certBundle.regenerated) {
                httpsServer.setSecureContext({
                    key: certBundle.key,
                    cert: certBundle.cert,
                });
            }
            const interfaces = await getNetworkInterfacesWithQR(HTTPS_PORT);
            res.json({
                regenerated: certBundle.regenerated,
                ips: certBundle.ips,
                interfaces,
            });
        }
        catch (err) {
            res.status(500).json({ error: String(err) });
        }
    });
    // Allow clean 1-click app shutdown strictly from localhost (PC app window)
    app.post('/api/shutdown', (req, res) => {
        if (!isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        res.json({ ok: true });
        setTimeout(() => shutdown(), 150);
    });
    // Restrict PC control dashboard (/control) and OBS scene (/obs) strictly to localhost
    app.use((req, res, next) => {
        if (isLocalRequest(req)) {
            return next();
        }
        const p = req.path;
        if (p === '/') {
            res.redirect('/cam');
            return;
        }
        if (p === '/control' || p.startsWith('/control/') || p === '/obs' || p.startsWith('/obs/')) {
            res.status(403).type('text/plain').send('Acceso permitido unicamente desde esta PC (localhost).');
            return;
        }
        next();
    });
    // Local Virtual Camera bridge (/api/vcam/* and /vcam WebSocket) for Discord, Zoom, Meet, Teams
    const vcamWss = new WebSocketServer({ noServer: true, maxPayload: 12 * 1024 * 1024 });
    const virtualCam = new VirtualCamManager(vcamWss);
    app.get('/api/vcam/status', (req, res) => {
        if (!virtualCam.isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        res.json(virtualCam.getStatus());
    });
    app.post('/api/vcam/start', async (req, res) => {
        if (!virtualCam.isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        const body = (req.body ?? {});
        const status = await virtualCam.start({
            width: typeof body.width === 'number' ? body.width : undefined,
            height: typeof body.height === 'number' ? body.height : undefined,
            fps: typeof body.fps === 'number' ? body.fps : undefined,
        });
        res.json(status);
    });
    app.post('/api/vcam/stop', async (req, res) => {
        if (!virtualCam.isLocalRequest(req)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        const status = await virtualCam.stop();
        res.json(status);
    });
    // Frontend serving: static built bundle OR Vite dev middleware
    if (USE_PROD_STATIC && fs.existsSync(path.join(DIST_WEB_DIR, 'index.html'))) {
        app.use(express.static(DIST_WEB_DIR));
        app.get('*', (req, res, next) => {
            if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path.startsWith('/cert')) {
                return next();
            }
            res.sendFile(path.join(DIST_WEB_DIR, 'index.html'));
        });
    }
    else {
        const { createServer: createViteServer } = await import('vite');
        const vite = await createViteServer({
            configFile: path.join(ROOT_DIR, 'vite.config.ts'),
            server: {
                middlewareMode: true,
                hmr: { server: httpServer },
            },
            appType: 'spa',
        });
        app.use(vite.middlewares);
    }
    // WebSocket signaling (/ws), local TCP video relay (/stream), and local Virtual Camera bridge (/vcam)
    const wss = new WebSocketServer({ noServer: true });
    const hub = new SignalingHub(wss, {
        onAllLocalClientsClosed: !IS_DEV_FLAG && process.env.NO_AUTO_SHUTDOWN !== '1'
            ? () => {
                console.log('[server] Ventana cerrada y sin clientes locales activos; apagando servidor...');
                shutdown();
            }
            : undefined,
    });
    const streamWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    const streamRelay = new StreamRelay(streamWss);
    const attachUpgrade = (server, destroyUnknown) => {
        server.on('upgrade', (req, socket, head) => {
            if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
                socket.setNoDelay(true);
            }
            const urlPath = (req.url || '').split('?')[0];
            if (urlPath === '/ws') {
                wss.handleUpgrade(req, socket, head, (ws) => {
                    wss.emit('connection', ws, req);
                });
                return;
            }
            if (urlPath === '/stream') {
                streamWss.handleUpgrade(req, socket, head, (ws) => {
                    streamWss.emit('connection', ws, req);
                });
                return;
            }
            if (urlPath === '/vcam') {
                vcamWss.handleUpgrade(req, socket, head, (ws) => {
                    vcamWss.emit('connection', ws, req);
                });
                return;
            }
            if (destroyUnknown) {
                socket.destroy();
            }
        });
    };
    attachUpgrade(httpServer, USE_PROD_STATIC);
    attachUpgrade(httpsServer, true);
    await Promise.all([
        listenDualStack(httpServer, HTTP_PORT),
        listenDualStack(httpsServer, HTTPS_PORT),
    ]);
    const interfaces = await getNetworkInterfacesWithQR(HTTPS_PORT);
    console.log('\n============================================================');
    console.log('  Proyecto-Cam | iPhone 16e Webcam Local para PC y OBS');
    console.log('============================================================');
    console.log(`  Panel de Control (PC):  http://localhost:${HTTP_PORT}/control`);
    console.log(`  OBS Browser Source:     http://localhost:${HTTP_PORT}/obs`);
    console.log(`  Certificado HTTPS:      ${certBundle.mode}`);
    console.log('------------------------------------------------------------');
    if (interfaces.length === 0) {
        console.log('  No se detectaron interfaces de red LAN/USB activas.');
    }
    else {
        console.log('  URLs para abrir en Safari del iPhone 16e:');
        for (const iface of interfaces) {
            const badge = iface.kind === 'usb' ? '[USB - RECOMENDADO]' : `[${iface.kind.toUpperCase()}]`;
            console.log(`   ${badge} ${iface.camUrl}  (${iface.name})`);
        }
        const primary = interfaces[0];
        try {
            const qrTerminal = await QRCode.toString(primary.camUrl, { type: 'terminal', small: true });
            console.log(`\n  Escanea este QR desde el iPhone (${primary.label}):\n`);
            console.log(qrTerminal);
        }
        catch {
            // Ignore terminal QR failure
        }
    }
    console.log('============================================================\n');
    const shutdown = () => {
        virtualCam.dispose();
        hub.dispose();
        streamRelay.dispose();
        vcamWss.close();
        wss.close();
        streamWss.close();
        httpServer.close();
        httpsServer.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
start().catch((err) => {
    console.error('[server] Error al iniciar:', err);
    process.exit(1);
});
