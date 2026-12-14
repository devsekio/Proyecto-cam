import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import { DEFAULT_CAMERA_CONFIG, DEFAULT_CAMERA_STATUS, DEFAULT_VISUAL_CONFIG, QUALITY_PRESETS, } from '../shared/protocol.js';
import { getRootDir } from './certs.js';
import { getLocalIPv4Interfaces } from './network.js';
const CONFIG_PATH = path.join(getRootDir(), 'config.local.json');
function normalizeIp(raw) {
    if (!raw)
        return '127.0.0.1';
    if (raw === '::1')
        return '127.0.0.1';
    if (raw.startsWith('::ffff:'))
        return raw.slice(7);
    return raw;
}
function isLoopback(ip) {
    return ip === '127.0.0.1' || ip === '::1';
}
function sameSubnet24(a, b) {
    const pa = a.split('.');
    const pb = b.split('.');
    return pa.length === 4 && pb.length === 4 && pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2];
}
function resolveCandidateReplacementIPs(senderIp, targetIp) {
    // If sender is on the PC (localhost), resolve PC's LAN/USB IP matching the target's subnet first
    if (isLoopback(senderIp)) {
        const localIPs = getLocalIPv4Interfaces().map((iface) => iface.address);
        if (!isLoopback(targetIp)) {
            const matching = localIPs.filter((ip) => sameSubnet24(ip, targetIp));
            if (matching.length > 0)
                return matching;
        }
        return localIPs;
    }
    // If sender is remote (e.g. iPhone on 172.20.10.1), use its actual socket IPv4
    if (/^\d+\.\d+\.\d+\.\d+$/.test(senderIp)) {
        return [senderIp];
    }
    return [];
}
function expandMdnsCandidate(candidate, senderIp, targetIp) {
    const raw = candidate.candidate;
    if (!raw || !raw.includes('.local')) {
        return [candidate];
    }
    // Format: candidate:<foundation> <component> <proto> <priority> <addr> <port> typ <type> ...
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 8)
        return [candidate];
    const addr = parts[4];
    if (!addr.endsWith('.local'))
        return [candidate];
    const replacementIPs = resolveCandidateReplacementIPs(senderIp, targetIp);
    if (replacementIPs.length === 0)
        return [candidate];
    // Put direct LAN/USB IPv4 candidates BEFORE .local with higher priority so ICE connects in <100ms
    const out = [];
    replacementIPs.forEach((ip, idx) => {
        const cloned = [...parts];
        cloned[0] = `${parts[0]}v4${idx}`;
        const prio = Number(parts[3]);
        if (Number.isFinite(prio)) {
            cloned[3] = String(Math.min(2147483647, Math.max(1, prio + 16 - idx)));
        }
        cloned[4] = ip;
        out.push({
            ...candidate,
            candidate: cloned.join(' '),
        });
    });
    out.push(candidate);
    return out;
}
function injectDirectIpv4IntoSdp(sdpInit, senderIp, targetIp) {
    if (!sdpInit.sdp || !sdpInit.sdp.includes('.local')) {
        return sdpInit;
    }
    const replacementIPs = resolveCandidateReplacementIPs(senderIp, targetIp);
    if (replacementIPs.length === 0)
        return sdpInit;
    const lines = sdpInit.sdp.split(/\r?\n/);
    const outLines = [];
    for (const line of lines) {
        if (line.startsWith('a=candidate:') && line.includes('.local')) {
            const raw = line.slice(2); // strip 'a='
            const parts = raw.trim().split(/\s+/);
            if (parts.length >= 8 && parts[4].endsWith('.local')) {
                replacementIPs.forEach((ip, idx) => {
                    const cloned = [...parts];
                    cloned[0] = `${parts[0]}v4${idx}`;
                    const prio = Number(parts[3]);
                    if (Number.isFinite(prio)) {
                        cloned[3] = String(Math.min(2147483647, Math.max(1, prio + 16 - idx)));
                    }
                    cloned[4] = ip;
                    outLines.push(`a=${cloned.join(' ')}`);
                });
            }
        }
        outLines.push(line);
    }
    return {
        ...sdpInit,
        sdp: outLines.join('\r\n'),
    };
}
export class SignalingHub {
    wss;
    clients = new Map();
    cameraClientId = null;
    cameraConfig = { ...DEFAULT_CAMERA_CONFIG };
    visualConfig = { ...DEFAULT_VISUAL_CONFIG };
    cameraStatus = { ...DEFAULT_CAMERA_STATUS };
    obsStats = null;
    saveTimer = null;
    heartbeatTimer;
    hadControlClient = false;
    idleShutdownTimer = null;
    onAllLocalClientsClosed;
    constructor(wss, options) {
        this.wss = wss;
        this.onAllLocalClientsClosed = options?.onAllLocalClientsClosed;
        this.loadPersistedConfig();
        this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
        this.heartbeatTimer = setInterval(() => {
            for (const client of this.clients.values()) {
                if (!client.alive) {
                    client.ws.terminate();
                    continue;
                }
                client.alive = false;
                client.ws.ping();
            }
        }, 25_000);
    }
    dispose() {
        clearInterval(this.heartbeatTimer);
        if (this.idleShutdownTimer) {
            clearTimeout(this.idleShutdownTimer);
            this.idleShutdownTimer = null;
        }
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            this.saveConfigNow();
        }
    }
    loadPersistedConfig() {
        if (!fs.existsSync(CONFIG_PATH))
            return;
        try {
            const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
            if (raw.cameraConfig) {
                const validPreset = raw.cameraConfig.preset && raw.cameraConfig.preset in QUALITY_PRESETS
                    ? raw.cameraConfig.preset
                    : DEFAULT_CAMERA_CONFIG.preset;
                this.cameraConfig = {
                    ...DEFAULT_CAMERA_CONFIG,
                    ...raw.cameraConfig,
                    preset: validPreset,
                    oledBlackout: false,
                };
            }
            if (raw.visualConfig) {
                this.visualConfig = {
                    ...DEFAULT_VISUAL_CONFIG,
                    ...raw.visualConfig,
                };
            }
        }
        catch {
            // Ignore malformed local config
        }
    }
    saveConfigNow() {
        try {
            const payload = {
                cameraConfig: { ...this.cameraConfig, oledBlackout: false },
                visualConfig: this.visualConfig,
            };
            fs.writeFileSync(CONFIG_PATH, JSON.stringify(payload, null, 2));
        }
        catch {
            // Non-fatal
        }
    }
    scheduleSaveConfig() {
        if (this.saveTimer)
            clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.saveConfigNow();
        }, 300);
    }
    send(client, msg) {
        if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify(msg));
        }
    }
    broadcastToRole(role, msg, excludeClientId) {
        for (const client of this.clients.values()) {
            if (client.role === role && client.id !== excludeClientId) {
                this.send(client, msg);
            }
        }
    }
    getObsCount() {
        let count = 0;
        for (const client of this.clients.values()) {
            if (client.role === 'obs')
                count++;
        }
        return count;
    }
    getLocalDesktopClientCount() {
        let count = 0;
        for (const client of this.clients.values()) {
            if (client.role === 'control' || client.role === 'obs') {
                count++;
            }
        }
        return count;
    }
    cancelIdleShutdown() {
        if (this.idleShutdownTimer) {
            clearTimeout(this.idleShutdownTimer);
            this.idleShutdownTimer = null;
        }
    }
    checkIdleShutdown() {
        if (!this.hadControlClient || !this.onAllLocalClientsClosed)
            return;
        if (this.getLocalDesktopClientCount() > 0)
            return;
        this.cancelIdleShutdown();
        this.idleShutdownTimer = setTimeout(() => {
            this.idleShutdownTimer = null;
            if (this.hadControlClient && this.getLocalDesktopClientCount() === 0) {
                this.onAllLocalClientsClosed?.();
            }
        }, 5000);
    }
    getStateSnapshot() {
        return {
            cameraConfig: this.cameraConfig,
            visualConfig: this.visualConfig,
            cameraStatus: this.cameraStatus,
            obsCount: this.getObsCount(),
            obsStats: this.obsStats,
        };
    }
    handleConnection(ws, req) {
        const id = crypto.randomBytes(6).toString('hex');
        const remoteIp = normalizeIp(req?.socket?.remoteAddress);
        const client = {
            id,
            role: null,
            ws,
            remoteIp,
            isViewer: false,
            fullQuality: false,
            alive: true,
        };
        this.clients.set(id, client);
        ws.on('pong', () => {
            client.alive = true;
        });
        ws.on('message', (data) => {
            try {
                const msg = JSON.parse(data.toString());
                this.handleMessage(client, msg);
            }
            catch {
                // Ignore malformed messages
            }
        });
        ws.on('close', () => this.handleDisconnect(client));
        ws.on('error', () => this.handleDisconnect(client));
    }
    handleMessage(client, msg) {
        switch (msg.type) {
            case 'ping': {
                this.send(client, { type: 'pong' });
                return;
            }
            case 'register': {
                this.registerClient(client, msg.role);
                return;
            }
            case 'viewer-join': {
                if (!isLoopback(client.remoteIp) || (client.role !== 'control' && client.role !== 'obs')) {
                    return;
                }
                client.isViewer = true;
                client.fullQuality = Boolean(msg.fullQuality);
                if (this.cameraClientId) {
                    const camera = this.clients.get(this.cameraClientId);
                    if (camera) {
                        this.send(camera, {
                            type: 'viewer-join',
                            viewerId: client.id,
                            viewerRole: client.role ?? undefined,
                            fullQuality: client.fullQuality,
                        });
                    }
                }
                return;
            }
            case 'viewer-quality': {
                if (!isLoopback(client.remoteIp) || (client.role !== 'control' && client.role !== 'obs')) {
                    return;
                }
                client.fullQuality = Boolean(msg.fullQuality);
                if (client.isViewer && this.cameraClientId) {
                    const camera = this.clients.get(this.cameraClientId);
                    if (camera) {
                        this.send(camera, {
                            type: 'viewer-quality',
                            viewerId: client.id,
                            fullQuality: client.fullQuality,
                        });
                    }
                }
                return;
            }
            case 'viewer-leave': {
                if (!isLoopback(client.remoteIp))
                    return;
                if (client.isViewer) {
                    client.isViewer = false;
                    client.fullQuality = false;
                    if (this.cameraClientId) {
                        const camera = this.clients.get(this.cameraClientId);
                        if (camera) {
                            this.send(camera, { type: 'viewer-leave', viewerId: client.id });
                        }
                    }
                }
                return;
            }
            case 'rtc-offer': {
                const target = this.clients.get(msg.targetId);
                if (target) {
                    console.log(`[rtc] offer: ${client.role}(${client.remoteIp}) -> ${target.role}(${target.remoteIp})`);
                    const patchedSdp = injectDirectIpv4IntoSdp(msg.sdp, client.remoteIp, target.remoteIp);
                    this.send(target, { type: 'rtc-offer', fromId: client.id, sdp: patchedSdp });
                }
                return;
            }
            case 'rtc-answer': {
                const target = this.clients.get(msg.targetId);
                if (target) {
                    console.log(`[rtc] answer: ${client.role}(${client.remoteIp}) -> ${target.role}(${target.remoteIp})`);
                    const patchedSdp = injectDirectIpv4IntoSdp(msg.sdp, client.remoteIp, target.remoteIp);
                    this.send(target, { type: 'rtc-answer', fromId: client.id, sdp: patchedSdp });
                }
                return;
            }
            case 'rtc-ice': {
                const target = this.clients.get(msg.targetId);
                if (target && msg.candidate) {
                    const candidates = expandMdnsCandidate(msg.candidate, client.remoteIp, target.remoteIp);
                    if (candidates.length > 1) {
                        const injectedAddr = candidates[0].candidate?.split(/\s+/)[4] ?? '?';
                        console.log(`[rtc] mDNS resuelto (${client.role} -> ${target.role}): .local -> ${injectedAddr}`);
                    }
                    for (const cand of candidates) {
                        this.send(target, { type: 'rtc-ice', fromId: client.id, candidate: cand });
                    }
                }
                return;
            }
            case 'update-camera-config': {
                if (!isLoopback(client.remoteIp) && client.id !== this.cameraClientId) {
                    return;
                }
                this.cameraConfig = { ...this.cameraConfig, ...msg.patch };
                this.scheduleSaveConfig();
                this.broadcastToRole('camera', { type: 'camera-config', config: this.cameraConfig }, client.id);
                this.broadcastToRole('control', { type: 'camera-config', config: this.cameraConfig }, client.id);
                this.broadcastToRole('obs', { type: 'camera-config', config: this.cameraConfig }, client.id);
                return;
            }
            case 'update-visual-config': {
                if (!isLoopback(client.remoteIp))
                    return;
                this.visualConfig = { ...this.visualConfig, ...msg.patch };
                this.scheduleSaveConfig();
                this.broadcastToRole('obs', { type: 'visual-config', config: this.visualConfig }, client.id);
                this.broadcastToRole('control', { type: 'visual-config', config: this.visualConfig }, client.id);
                return;
            }
            case 'reset-visual-config': {
                if (!isLoopback(client.remoteIp))
                    return;
                this.visualConfig = { ...DEFAULT_VISUAL_CONFIG };
                this.scheduleSaveConfig();
                this.broadcastToRole('obs', { type: 'visual-config', config: this.visualConfig });
                this.broadcastToRole('control', { type: 'visual-config', config: this.visualConfig });
                return;
            }
            case 'camera-status': {
                if (client.role !== 'camera')
                    return;
                this.cameraStatus = {
                    ...this.cameraStatus,
                    ...msg.status,
                    connected: true,
                };
                this.broadcastToRole('control', { type: 'camera-status', status: this.cameraStatus });
                this.broadcastToRole('obs', { type: 'camera-status', status: this.cameraStatus });
                return;
            }
            case 'obs-stats': {
                if (client.role !== 'obs')
                    return;
                this.obsStats = msg.stats;
                this.broadcastToRole('control', {
                    type: 'obs-stats',
                    stats: this.obsStats,
                    obsCount: this.getObsCount(),
                });
                return;
            }
            case 'request-reconnect': {
                if (!isLoopback(client.remoteIp) && client.id !== this.cameraClientId) {
                    return;
                }
                if (this.cameraClientId) {
                    const camera = this.clients.get(this.cameraClientId);
                    if (camera) {
                        for (const c of this.clients.values()) {
                            if (c.isViewer) {
                                this.send(camera, {
                                    type: 'viewer-join',
                                    viewerId: c.id,
                                    viewerRole: c.role ?? undefined,
                                    fullQuality: c.fullQuality,
                                });
                            }
                        }
                    }
                }
                return;
            }
        }
    }
    registerClient(client, role) {
        // Only localhost (this PC) is permitted to register as control dashboard or OBS viewer
        if ((role === 'control' || role === 'obs') && !isLoopback(client.remoteIp)) {
            client.ws.close(1008, 'Desktop roles restricted to localhost');
            return;
        }
        client.role = role;
        if (role === 'control') {
            this.hadControlClient = true;
            this.cancelIdleShutdown();
        }
        else if (role === 'obs') {
            this.cancelIdleShutdown();
        }
        console.log(`[ws] conectado: ${role} (${client.remoteIp})`);
        this.send(client, { type: 'registered', clientId: client.id, role });
        this.send(client, { type: 'state-sync', state: this.getStateSnapshot() });
        if (role === 'camera') {
            if (this.cameraClientId && this.cameraClientId !== client.id) {
                const previous = this.clients.get(this.cameraClientId);
                if (previous) {
                    previous.role = null;
                    previous.ws.close(4001, 'Replaced by a newer camera connection');
                }
            }
            this.cameraClientId = client.id;
            this.cameraStatus = {
                ...this.cameraStatus,
                connected: true,
                error: null,
            };
            this.broadcastToRole('control', { type: 'camera-status', status: this.cameraStatus });
            for (const viewer of this.clients.values()) {
                if (viewer.isViewer) {
                    this.send(viewer, { type: 'camera-ready', cameraId: client.id });
                    this.send(client, {
                        type: 'viewer-join',
                        viewerId: viewer.id,
                        viewerRole: viewer.role ?? undefined,
                        fullQuality: viewer.fullQuality,
                    });
                }
            }
            return;
        }
        if (role === 'obs') {
            client.isViewer = true;
            this.broadcastToRole('control', {
                type: 'obs-stats',
                stats: this.obsStats,
                obsCount: this.getObsCount(),
            });
            if (this.cameraClientId) {
                const camera = this.clients.get(this.cameraClientId);
                if (camera) {
                    this.send(client, { type: 'camera-ready', cameraId: camera.id });
                    this.send(camera, {
                        type: 'viewer-join',
                        viewerId: client.id,
                        viewerRole: client.role ?? undefined,
                    });
                }
            }
        }
    }
    handleDisconnect(client) {
        if (!this.clients.has(client.id))
            return;
        this.clients.delete(client.id);
        if (client.role) {
            console.log(`[ws] desconectado: ${client.role} (${client.remoteIp})`);
        }
        if (client.id === this.cameraClientId) {
            this.cameraClientId = null;
            this.cameraStatus = { ...DEFAULT_CAMERA_STATUS, connected: false, streaming: false };
            this.obsStats = null;
            this.broadcastToRole('control', { type: 'camera-status', status: this.cameraStatus });
            this.broadcastToRole('control', {
                type: 'obs-stats',
                stats: null,
                obsCount: this.getObsCount(),
            });
            for (const viewer of this.clients.values()) {
                if (viewer.isViewer) {
                    this.send(viewer, { type: 'camera-disconnected' });
                }
            }
            return;
        }
        if (client.isViewer && this.cameraClientId) {
            const camera = this.clients.get(this.cameraClientId);
            if (camera) {
                this.send(camera, { type: 'viewer-leave', viewerId: client.id });
            }
        }
        if (client.role === 'obs') {
            const obsCount = this.getObsCount();
            if (obsCount === 0) {
                this.obsStats = null;
            }
            this.broadcastToRole('control', {
                type: 'obs-stats',
                stats: this.obsStats,
                obsCount,
            });
        }
        if (client.role === 'control' || client.role === 'obs') {
            this.checkIdleShutdown();
        }
    }
}
