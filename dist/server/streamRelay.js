import { WebSocket } from 'ws';
function isLocalSocket(remoteAddress) {
    if (!remoteAddress)
        return false;
    return (remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1');
}
export class StreamRelay {
    wss;
    camera = null;
    viewers = new Set();
    maxAckedSeq = 0;
    lastKeyframeReqAt = 0;
    heartbeatTimer;
    constructor(wss) {
        this.wss = wss;
        this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
        this.heartbeatTimer = setInterval(() => {
            const peers = [...this.viewers];
            if (this.camera)
                peers.push(this.camera);
            for (const peer of peers) {
                if (!peer.alive) {
                    peer.ws.terminate();
                    continue;
                }
                peer.alive = false;
                peer.ws.ping();
            }
        }, 25_000);
    }
    dispose() {
        clearInterval(this.heartbeatTimer);
    }
    notifyCameraViewerCount() {
        if (this.camera && this.camera.ws.readyState === WebSocket.OPEN) {
            this.camera.ws.send(JSON.stringify({ type: 'tcp-viewers', count: this.viewers.size }));
        }
    }
    forwardAck(seq) {
        if (seq <= this.maxAckedSeq)
            return;
        this.maxAckedSeq = seq;
        if (this.camera && this.camera.ws.readyState === WebSocket.OPEN) {
            this.camera.ws.send(JSON.stringify({ type: 'ack', seq }));
        }
    }
    requestKeyFrameThrottled(force = false) {
        if (!this.camera || this.camera.ws.readyState !== WebSocket.OPEN)
            return;
        const now = Date.now();
        if (!force && now - this.lastKeyframeReqAt < 180)
            return;
        this.lastKeyframeReqAt = now;
        this.camera.ws.send(JSON.stringify({ type: 'request-keyframe' }));
    }
    handleConnection(ws, req) {
        const url = new URL(req?.url || '/stream', 'http://localhost');
        const roleParam = url.searchParams.get('role');
        const role = roleParam === 'camera' || roleParam === 'obs' || roleParam === 'control'
            ? roleParam
            : 'control';
        // Only localhost (this PC) is allowed to receive video streams as a viewer
        if (role !== 'camera' && !isLocalSocket(req?.socket?.remoteAddress)) {
            ws.close(1008, 'Viewer roles restricted to localhost');
            return;
        }
        const peer = { role, ws, alive: true };
        ws.on('pong', () => {
            peer.alive = true;
        });
        if (role === 'camera') {
            if (this.camera && this.camera.ws !== ws) {
                this.camera.ws.close(4001, 'Replaced by newer camera stream');
            }
            this.camera = peer;
            this.maxAckedSeq = 0;
            console.log(`[stream-tcp] cámara conectada (espectadores: ${this.viewers.size})`);
            this.notifyCameraViewerCount();
            ws.on('message', (data, isBinary) => {
                if (!isBinary)
                    return;
                let droppedForSlowViewer = false;
                for (const viewer of this.viewers) {
                    if (viewer.ws.readyState !== WebSocket.OPEN)
                        continue;
                    // High buffer ceiling avoids dropping H.264 P-frames during transient Wi-Fi jitter
                    if (viewer.ws.bufferedAmount > 1_200_000) {
                        droppedForSlowViewer = true;
                        continue;
                    }
                    viewer.ws.send(data, { binary: true });
                }
                if (droppedForSlowViewer) {
                    this.requestKeyFrameThrottled(false);
                }
            });
            const cleanupCamera = () => {
                if (this.camera === peer) {
                    this.camera = null;
                    this.maxAckedSeq = 0;
                    console.log('[stream-tcp] cámara desconectada');
                }
            };
            ws.on('close', cleanupCamera);
            ws.on('error', cleanupCamera);
            return;
        }
        // Viewer (obs or control)
        this.viewers.add(peer);
        console.log(`[stream-tcp] receptor ${role} conectado (total: ${this.viewers.size})`);
        this.notifyCameraViewerCount();
        this.requestKeyFrameThrottled(true);
        ws.on('message', (data, isBinary) => {
            if (isBinary)
                return;
            try {
                const msg = JSON.parse(data.toString());
                if (msg.type === 'ack' && typeof msg.seq === 'number') {
                    this.forwardAck(msg.seq);
                }
                else if (msg.type === 'request-keyframe') {
                    this.requestKeyFrameThrottled(false);
                }
            }
            catch {
                // Ignore malformed ack
            }
        });
        const cleanupViewer = () => {
            if (this.viewers.delete(peer)) {
                console.log(`[stream-tcp] receptor ${role} desconectado (total: ${this.viewers.size})`);
                this.notifyCameraViewerCount();
            }
        };
        ws.on('close', cleanupViewer);
        ws.on('error', cleanupViewer);
    }
}
