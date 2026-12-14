import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { getRootDir } from './certs.js';
const OBS_VCAM_CLSID = '{A3FCE0F5-3493-419F-958A-ABA1250EC20B}';
const DEVICE_NAME = 'OBS Virtual Camera';
const MAGIC_VCAM = 0x4d414356; // "VCAM"
const MAGIC_VCAS = 0x53414356; // "VCAS"
const MAGIC_STOP = 0x504f5453; // "STOP"
function isLocalSocket(remoteAddress) {
    if (!remoteAddress)
        return false;
    return (remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1');
}
function findCscExe() {
    const windir = process.env.WINDIR || 'C:\\Windows';
    const candidates = [
        path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}
function checkObsVirtualCamRegistered() {
    if (process.platform !== 'win32')
        return false;
    try {
        execFileSync('reg.exe', ['query', `HKLM\\SOFTWARE\\Classes\\CLSID\\${OBS_VCAM_CLSID}\\InprocServer32`], { stdio: 'ignore', windowsHide: true });
        return true;
    }
    catch {
        const commonDlls = [
            'C:\\Program Files\\obs-studio\\core\\win-dshow\\data\\obs-virtualcam-module64.dll',
            'C:\\Program Files\\obs-studio\\data\\obs-plugins\\win-dshow\\obs-virtualcam-module64.dll',
        ];
        return commonDlls.some((p) => fs.existsSync(p));
    }
}
export class VirtualCamManager {
    wss;
    rootDir = getRootDir();
    csPath = path.join(this.rootDir, 'server', 'vcam', 'ProyectoCamVcam.cs');
    exeDir = path.join(this.rootDir, 'dist', 'vcam');
    exePath = path.join(this.exeDir, 'ProyectoCamVcam.exe');
    driverInstalled = checkObsVirtualCamRegistered();
    proc = null;
    active = false;
    starting = false;
    width = 1920;
    height = 1080;
    fps = 30;
    framesWritten = 0;
    lastFrameAt = 0;
    error = null;
    stdoutBuf = '';
    feederWs = null;
    cmdHeaderBuf = Buffer.alloc(8);
    constructor(wss) {
        this.wss = wss;
        this.wss.on('connection', (ws, req) => this.handleFeederConnection(ws, req));
    }
    isLocalRequest(req) {
        return isLocalSocket(req.socket?.remoteAddress);
    }
    getStatus() {
        const receivingLiveFrames = this.active && this.lastFrameAt > 0 && Date.now() - this.lastFrameAt < 2200;
        return {
            supported: process.platform === 'win32',
            driverInstalled: this.driverInstalled,
            deviceName: DEVICE_NAME,
            active: this.active,
            starting: this.starting,
            width: this.width,
            height: this.height,
            fps: this.fps,
            receivingLiveFrames,
            framesWritten: this.framesWritten,
            error: this.error,
        };
    }
    ensureBinaryCompiled() {
        const exeExists = fs.existsSync(this.exePath);
        const csExists = fs.existsSync(this.csPath);
        if (exeExists && !csExists) {
            return;
        }
        if (exeExists && csExists) {
            const exeMtime = fs.statSync(this.exePath).mtimeMs;
            const csMtime = fs.statSync(this.csPath).mtimeMs;
            if (exeMtime >= csMtime) {
                return;
            }
        }
        if (!csExists) {
            throw new Error('No se encontró el código fuente del módulo de Cámara Virtual.');
        }
        const csc = findCscExe();
        if (!csc) {
            throw new Error('No se encontró el compilador .NET integrado de Windows (csc.exe).');
        }
        fs.mkdirSync(this.exeDir, { recursive: true });
        execFileSync(csc, [
            '/nologo',
            '/optimize+',
            '/unsafe',
            '/target:exe',
            `/out:${this.exePath}`,
            this.csPath,
        ], { windowsHide: true, stdio: 'pipe' });
    }
    async start(options) {
        if (process.platform !== 'win32') {
            this.error = 'La Cámara Virtual directa requiere Windows.';
            return this.getStatus();
        }
        if (!this.driverInstalled) {
            this.driverInstalled = checkObsVirtualCamRegistered();
        }
        if (!this.driverInstalled) {
            this.error =
                'No se detectó el driver "OBS Virtual Camera" en Windows. Instala OBS Studio una vez en esta PC para registrar el dispositivo de cámara.';
            return this.getStatus();
        }
        const reqW = options?.width && options.width >= 640 ? options.width & ~1 : 1920;
        const reqH = options?.height && options.height >= 360 ? options.height & ~1 : 1080;
        const reqFps = options?.fps && options.fps >= 15 && options.fps <= 60 ? options.fps : 30;
        // If already running with different requested resolution, restart cleanly
        if (this.proc && this.active) {
            if (this.width === reqW && this.height === reqH && this.fps === reqFps) {
                this.error = null;
                return this.getStatus();
            }
            await this.stop();
        }
        if (this.starting) {
            return this.getStatus();
        }
        this.starting = true;
        this.error = null;
        try {
            this.ensureBinaryCompiled();
        }
        catch (err) {
            this.starting = false;
            this.error = err instanceof Error ? err.message : String(err);
            return this.getStatus();
        }
        return await new Promise((resolve) => {
            let settled = false;
            this.stdoutBuf = '';
            this.framesWritten = 0;
            this.lastFrameAt = 0;
            const child = spawn(this.exePath, [String(reqW), String(reqH), String(reqFps)], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            });
            this.proc = child;
            let stderrText = '';
            const finishStart = (ok, errMsg) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(startTimer);
                this.starting = false;
                this.active = ok;
                this.error = errMsg;
                if (ok) {
                    this.notifyFeederFormat();
                }
                resolve(this.getStatus());
            };
            const startTimer = setTimeout(() => {
                finishStart(false, 'Tiempo de espera agotado al iniciar la Cámara Virtual.');
                this.killChild();
            }, 3500);
            child.stdout.on('data', (chunk) => {
                this.stdoutBuf += chunk.toString('ascii');
                let nl = this.stdoutBuf.indexOf('\n');
                while (nl !== -1) {
                    const line = this.stdoutBuf.slice(0, nl).trim();
                    this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
                    nl = this.stdoutBuf.indexOf('\n');
                    if (!line)
                        continue;
                    if (line === 'K') {
                        this.framesWritten++;
                        this.lastFrameAt = Date.now();
                        if (this.feederWs && this.feederWs.readyState === WebSocket.OPEN) {
                            this.feederWs.send('K');
                        }
                        continue;
                    }
                    if (line.startsWith('READY:')) {
                        // Format: READY:1920x1080:30
                        const parts = line.slice(6).split(':');
                        const dims = (parts[0] || '').split('x');
                        const actualW = Number(dims[0]) || reqW;
                        const actualH = Number(dims[1]) || reqH;
                        const actualFps = Number(parts[1]) || reqFps;
                        this.width = actualW;
                        this.height = actualH;
                        this.fps = actualFps;
                        console.log(`[vcam] Cámara Virtual activa (${this.width}x${this.height} @ ${this.fps}fps -> "${DEVICE_NAME}")`);
                        finishStart(true, null);
                        continue;
                    }
                    if (line.startsWith('SIZE:')) {
                        const dims = line.slice(5).split('x');
                        const actualW = Number(dims[0]);
                        const actualH = Number(dims[1]);
                        if (actualW >= 320 && actualH >= 240) {
                            this.width = actualW;
                            this.height = actualH;
                            this.notifyFeederFormat();
                        }
                    }
                }
            });
            child.stderr.on('data', (chunk) => {
                stderrText += chunk.toString('utf8');
            });
            child.on('error', (err) => {
                if (this.proc === child)
                    this.proc = null;
                this.active = false;
                finishStart(false, `No se pudo ejecutar Cámara Virtual: ${err.message}`);
            });
            child.on('close', (code) => {
                const wasActive = this.active;
                if (this.proc === child) {
                    this.proc = null;
                }
                this.active = false;
                this.starting = false;
                this.lastFrameAt = 0;
                if (!settled) {
                    if (code === 10 || stderrText.includes('ERR:OBS_ACTIVE')) {
                        finishStart(false, 'OBS Studio ya tiene su Cámara Virtual encendida en este momento. Ciérrala en OBS o úsala directamente.');
                    }
                    else {
                        finishStart(false, `El módulo de Cámara Virtual terminó inesperadamente (código ${code ?? '?'}).`);
                    }
                    return;
                }
                if (wasActive) {
                    console.log('[vcam] Cámara Virtual detenida');
                    this.notifyFeederStopped();
                }
            });
        });
    }
    async stop() {
        this.error = null;
        const child = this.proc;
        if (!child) {
            this.active = false;
            this.starting = false;
            this.lastFrameAt = 0;
            return this.getStatus();
        }
        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(killTimer);
                resolve();
            };
            const killTimer = setTimeout(() => {
                this.killChild();
                finish();
            }, 450);
            child.once('close', finish);
            try {
                if (child.stdin.writable) {
                    const stopBuf = Buffer.alloc(8);
                    stopBuf.writeUInt32LE(MAGIC_STOP, 0);
                    stopBuf.writeUInt32LE(0, 4);
                    child.stdin.write(stopBuf);
                    child.stdin.end();
                }
                else {
                    this.killChild();
                    finish();
                }
            }
            catch {
                this.killChild();
                finish();
            }
        });
        this.active = false;
        this.starting = false;
        this.lastFrameAt = 0;
        return this.getStatus();
    }
    dispose() {
        if (this.feederWs) {
            try {
                this.feederWs.close();
            }
            catch {
                // Ignore
            }
            this.feederWs = null;
        }
        if (this.proc) {
            try {
                if (this.proc.stdin.writable) {
                    const stopBuf = Buffer.alloc(8);
                    stopBuf.writeUInt32LE(MAGIC_STOP, 0);
                    stopBuf.writeUInt32LE(0, 4);
                    this.proc.stdin.write(stopBuf);
                    this.proc.stdin.end();
                }
            }
            catch {
                // Ignore
            }
            this.killChild();
        }
        this.active = false;
        this.starting = false;
    }
    killChild() {
        if (this.proc) {
            const p = this.proc;
            this.proc = null;
            try {
                p.kill();
            }
            catch {
                // Ignore
            }
        }
    }
    sendStandbyCommand() {
        if (!this.proc || !this.active || !this.proc.stdin.writable)
            return;
        try {
            const buf = Buffer.alloc(8);
            buf.writeUInt32LE(MAGIC_VCAS, 0);
            buf.writeUInt32LE(0, 4);
            this.proc.stdin.write(buf);
            this.lastFrameAt = 0;
        }
        catch {
            // Ignore pipe error
        }
    }
    notifyFeederFormat() {
        if (this.feederWs && this.feederWs.readyState === WebSocket.OPEN) {
            this.feederWs.send(JSON.stringify({
                type: 'format',
                active: this.active,
                width: this.width,
                height: this.height,
                fps: this.fps,
            }));
        }
    }
    notifyFeederStopped() {
        if (this.feederWs && this.feederWs.readyState === WebSocket.OPEN) {
            this.feederWs.send(JSON.stringify({ type: 'stopped' }));
        }
    }
    handleFeederConnection(ws, req) {
        if (!isLocalSocket(req?.socket?.remoteAddress)) {
            ws.close(1008, 'Localhost only');
            return;
        }
        if (this.feederWs && this.feederWs !== ws) {
            try {
                this.feederWs.close(4001, 'Replaced by newer local feeder');
            }
            catch {
                // Ignore
            }
        }
        this.feederWs = ws;
        this.notifyFeederFormat();
        ws.on('message', (data, isBinary) => {
            if (!isBinary) {
                try {
                    const msg = JSON.parse(data.toString());
                    if (msg.type === 'standby') {
                        this.sendStandbyCommand();
                    }
                }
                catch {
                    // Ignore malformed JSON
                }
                return;
            }
            if (!this.active || !this.proc || !this.proc.stdin.writable) {
                return;
            }
            const payload = Buffer.isBuffer(data)
                ? data
                : Array.isArray(data)
                    ? Buffer.concat(data)
                    : Buffer.from(data);
            // Avoid queuing stale frames in stdin pipe if CPU spikes momentarily
            if (this.proc.stdin.writableLength > payload.byteLength * 2) {
                ws.send('K');
                return;
            }
            try {
                this.cmdHeaderBuf.writeUInt32LE(MAGIC_VCAM, 0);
                this.cmdHeaderBuf.writeUInt32LE(payload.byteLength, 4);
                this.proc.stdin.write(this.cmdHeaderBuf);
                this.proc.stdin.write(payload);
            }
            catch {
                // Ignore transient write error during shutdown
            }
        });
        const cleanup = () => {
            if (this.feederWs === ws) {
                this.feederWs = null;
                this.sendStandbyCommand();
            }
        };
        ws.on('close', cleanup);
        ws.on('error', cleanup);
    }
}
