import { QUALITY_PRESETS, type CameraConfig, type StreamStats } from '@shared/protocol';

const MAGIC_H264 = 0x48; // 'H' - WebCodecs Hardware H.264 Annex-B packet (12-byte header)
const MAGIC_JPEG = 0x4a; // 'J' - Legacy JPEG packet (8-byte header)

// Allow up to 12 H.264 delta frames in flight so 30/60fps is never capped by Wi-Fi round-trip ACK latency
const MAX_IN_FLIGHT_H264 = 12;
const MAX_IN_FLIGHT_JPEG = 2;
const ACK_STALL_TIMEOUT_MS = 180;

// Drop raw input frames BEFORE encoding when socket has >180KB queued, preserving H.264 reference chain
const PRE_ENCODE_BACKPRESSURE_BYTES = 180_000;
// Only drop an already-encoded chunk as a last resort (>1.4MB) to avoid triggering IDR keyframe storms
const EMERGENCY_DROP_ENCODED_BYTES = 1_400_000;

// Prioritize Constrained High (640c) and Constrained Baseline (42e0/4200):
// constraint_set1_flag=1 disables B-frame reordering in Apple VideoToolbox for zero latency & smooth Wi-Fi pacing
const H264_CODEC_CANDIDATES = [
  'avc1.640c33', // Constrained High Level 5.1 (4K, zero B-frames)
  'avc1.640c2a', // Constrained High Level 4.2 (1080p60, zero B-frames)
  'avc1.640c28', // Constrained High Level 4.0 (1080p30, zero B-frames)
  'avc1.42e02a', // Constrained Baseline Level 4.2 (zero B-frames)
  'avc1.42e028', // Constrained Baseline Level 4.0 (zero B-frames)
  'avc1.42002a', // Baseline Level 4.2 (zero B-frames)
  'avc1.42001f', // Baseline Level 3.1 (zero B-frames)
  'avc1.640033', // High Level 5.1 fallback
  'avc1.64002a', // High Level 4.2 fallback
] as const;

function rotationToIndex(rot: 0 | 90 | 180 | 270): number {
  if (rot === 90) return 1;
  if (rot === 180) return 2;
  if (rot === 270) return 3;
  return 0;
}

function indexToRotation(idx: number): 0 | 90 | 180 | 270 {
  const m = idx & 0x03;
  if (m === 1) return 90;
  if (m === 2) return 180;
  if (m === 3) return 270;
  return 0;
}

function clampTcpBitrateBps(maxBitrateKbps: number, width: number): number {
  // Keep TCP WebSocket bitrate friendly to home Wi-Fi to avoid TCP head-of-line blocking stalls
  const capKbps = width > 1920 ? 11000 : width > 1280 ? 7500 : 4800;
  return Math.max(1200, Math.min(capKbps, maxBitrateKbps)) * 1000;
}

function extractAvcCodecFromAnnexB(data: Uint8Array): string | null {
  const len = data.length;
  for (let i = 0; i < len - 7; i++) {
    let nalOffset = -1;
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        nalOffset = i + 3;
      } else if (data[i + 2] === 0 && data[i + 3] === 1) {
        nalOffset = i + 4;
      }
    }
    if (nalOffset !== -1 && nalOffset + 3 < len) {
      const nalType = data[nalOffset] & 0x1f;
      if (nalType === 7) {
        const p = data[nalOffset + 1].toString(16).padStart(2, '0');
        const c = data[nalOffset + 2].toString(16).padStart(2, '0');
        const l = data[nalOffset + 3].toString(16).padStart(2, '0');
        return `avc1.${p}${c}${l}`;
      }
      i = nalOffset;
    }
  }
  return null;
}

const WORKER_SCRIPT = `
const MAGIC_H264 = 0x48;
const CODECS = [
  'avc1.640c33',
  'avc1.640c2a',
  'avc1.640c28',
  'avc1.42e02a',
  'avc1.42e028',
  'avc1.42002a',
  'avc1.42001f',
  'avc1.640033',
  'avc1.64002a',
];

let running = false;
let track = null;
let encoder = null;
let activeBaseConfig = null;
let configuredDims = '';
let configuredRate = '';
let lastReconfigMs = 0;
let chosenCodecIdx = 1;
let forceKeyFrame = true;
let frameCounter = 0;
let seq = 0;
let ackedSeq = 0;
let wsBufferedBytes = 0;
let autoRotIdx = 0;
let targetFps = 30;
let bitrateBps = 5500000;
let lastEncodeMs = 0;
let syntheticPtsUs = 0;

async function pickSupportedConfig(width, height, fps, bps) {
  for (let i = 0; i < CODECS.length; i++) {
    const codec = CODECS[i];
    if (width > 1920 && !codec.endsWith('33')) continue;
    const cfg = {
      codec,
      width,
      height,
      bitrate: bps,
      framerate: fps,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
      avc: { format: 'annexb' },
    };
    try {
      const res = await VideoEncoder.isConfigSupported(cfg);
      if (res && res.supported) {
        return { config: res.config || cfg, idx: i };
      }
    } catch {}
  }
  return null;
}

function closeEncoder() {
  if (encoder) {
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {}
    encoder = null;
  }
  activeBaseConfig = null;
  configuredDims = '';
  configuredRate = '';
}

function stopAll() {
  running = false;
  closeEncoder();
  if (track) {
    try { track.stop(); } catch {}
    track = null;
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'stop') {
    stopAll();
    return;
  }

  if (msg.type === 'ack') {
    if (typeof msg.seq === 'number' && msg.seq > ackedSeq) {
      ackedSeq = msg.seq;
    }
    if (typeof msg.buffered === 'number') {
      wsBufferedBytes = msg.buffered;
    }
    return;
  }

  if (msg.type === 'buffer') {
    if (typeof msg.buffered === 'number') {
      wsBufferedBytes = msg.buffered;
    }
    return;
  }

  if (msg.type === 'request-keyframe') {
    forceKeyFrame = true;
    return;
  }

  if (msg.type === 'update') {
    if (typeof msg.fps === 'number') targetFps = msg.fps;
    if (typeof msg.bitrateBps === 'number') bitrateBps = msg.bitrateBps;
    if (typeof msg.autoRotIdx === 'number') autoRotIdx = msg.autoRotIdx;
    return;
  }

  if (msg.type === 'start') {
    stopAll();
    const incomingTrack = msg.track;
    if (
      typeof self.MediaStreamTrackProcessor !== 'function' ||
      typeof self.VideoEncoder !== 'function'
    ) {
      if (incomingTrack) {
        try { incomingTrack.stop(); } catch {}
      }
      self.postMessage({ type: 'unsupported' });
      return;
    }

    track = incomingTrack;
    targetFps = msg.fps || 30;
    bitrateBps = msg.bitrateBps || 5500000;
    autoRotIdx = msg.autoRotIdx || 0;
    running = true;
    forceKeyFrame = true;
    frameCounter = 0;
    seq = 0;
    ackedSeq = 0;
    wsBufferedBytes = 0;
    syntheticPtsUs = 0;
    lastEncodeMs = 0;

    let reader;
    try {
      const processor = new self.MediaStreamTrackProcessor({ track });
      reader = processor.readable.getReader();
    } catch {
      stopAll();
      self.postMessage({ type: 'unsupported' });
      return;
    }

    self.postMessage({ type: 'ready' });

    while (running) {
      let result;
      try {
        result = await reader.read();
      } catch {
        break;
      }
      if (!result || result.done || !result.value) break;
      const frame = result.value;

      try {
        if (!running) continue;
        const now = performance.now();
        const minInterval = (1000 / Math.max(15, targetFps)) * 0.84;
        if (now - lastEncodeMs < minInterval) continue;

        // Pre-encode backpressure: skip raw input frame BEFORE encoding so H.264 reference chain stays valid!
        if (wsBufferedBytes > ${PRE_ENCODE_BACKPRESSURE_BYTES}) {
          continue;
        }

        const inFlight = seq - ackedSeq;
        if (inFlight >= ${MAX_IN_FLIGHT_H264} && now - lastEncodeMs < ${ACK_STALL_TIMEOUT_MS}) {
          continue;
        }

        const fw = frame.displayWidth || frame.codedWidth;
        const fh = frame.displayHeight || frame.codedHeight;
        if (!fw || !fh) continue;

        const nextDims = fw + 'x' + fh;
        const nextRate = targetFps + ':' + bitrateBps;

        if (!encoder || encoder.state !== 'configured' || configuredDims !== nextDims) {
          closeEncoder();
          const picked = await pickSupportedConfig(fw, fh, targetFps, bitrateBps);
          if (!picked) {
            stopAll();
            self.postMessage({ type: 'unsupported' });
            return;
          }
          chosenCodecIdx = picked.idx;
          activeBaseConfig = picked.config;
          encoder = new VideoEncoder({
            output: (chunk) => {
              if (!running) return;
              const isKey = chunk.type === 'key';
              const curSeq = ++seq;
              const rot = fw < fh ? autoRotIdx : 0;
              syntheticPtsUs = (syntheticPtsUs + Math.round(1000000 / Math.max(15, targetFps))) >>> 0;

              const packet = new ArrayBuffer(12 + chunk.byteLength);
              const view = new DataView(packet);
              view.setUint8(0, MAGIC_H264);
              view.setUint8(1, (isKey ? 1 : 0) | ((rot & 0x03) << 1));
              view.setUint8(2, chosenCodecIdx);
              view.setUint8(3, 0);
              view.setUint32(4, curSeq, false);
              view.setUint32(8, syntheticPtsUs, false);
              chunk.copyTo(new Uint8Array(packet, 12));

              self.postMessage({ type: 'chunk', seq: curSeq, packet }, [packet]);
            },
            error: () => {
              closeEncoder();
              forceKeyFrame = true;
            },
          });
          encoder.configure(picked.config);
          configuredDims = nextDims;
          configuredRate = nextRate;
          lastReconfigMs = now;
          forceKeyFrame = true;
          frameCounter = 0;
        } else if (configuredRate !== nextRate && activeBaseConfig && now - lastReconfigMs >= 350) {
          // Live bitrate/fps update in-place WITHOUT closing VideoEncoder or forcing an IDR burst
          try {
            const updatedCfg = Object.assign({}, activeBaseConfig, {
              bitrate: bitrateBps,
              framerate: targetFps,
            });
            encoder.configure(updatedCfg);
            activeBaseConfig = updatedCfg;
            configuredRate = nextRate;
            lastReconfigMs = now;
          } catch {
            configuredRate = nextRate;
          }
        }

        if (encoder.encodeQueueSize > 2) {
          continue;
        }

        const keyInterval = Math.max(60, Math.round(targetFps * 3));
        const isKey = forceKeyFrame || frameCounter % keyInterval === 0;
        forceKeyFrame = false;
        frameCounter++;
        lastEncodeMs = now;
        encoder.encode(frame, { keyFrame: isKey });
      } catch {
        forceKeyFrame = true;
      } finally {
        frame.close();
      }
    }
  }
};
`;

export class TcpStreamSender {
  private ws: WebSocket | null = null;
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private workerActive = false;
  private workerUnsupported = false;

  private mainEncoder: VideoEncoder | null = null;
  private mainBaseConfig: VideoEncoderConfig | null = null;
  private mainEncoderDims = '';
  private mainEncoderRate = '';
  private mainLastReconfigAt = 0;
  private mainCodecIdx = 1;
  private mainForceKey = true;
  private mainFrameCount = 0;
  private mainPtsUs = 0;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private encodingJpeg = false;
  private rafId: number | null = null;
  private rvfcId: number | null = null;

  private viewerCount = 0;
  private running = false;
  private reconnectTimer: number | null = null;
  private lastSendAt = 0;
  private sentSeq = 0;
  private ackedSeq = 0;
  private sendTimes = new Map<number, number>();
  private videoEl: HTMLVideoElement | null = null;
  private mediaTrack: MediaStreamTrack | null = null;
  private config: CameraConfig;
  private autoRotation: 0 | 90 | 180 | 270 = 0;
  private onViewerCountChange?: (count: number) => void;
  private onLatencyUpdate?: (latencyMs: number) => void;

  constructor(
    initialConfig: CameraConfig,
    callbacks?: {
      onViewerCountChange?: (count: number) => void;
      onLatencyUpdate?: (latencyMs: number) => void;
    },
  ) {
    this.config = initialConfig;
    this.onViewerCountChange = callbacks?.onViewerCountChange;
    this.onLatencyUpdate = callbacks?.onLatencyUpdate;
  }

  public isActivelyStreaming(): boolean {
    return this.running && this.viewerCount > 0;
  }

  public needsDomVideoElement(): boolean {
    return this.running && this.viewerCount > 0 && !this.workerActive;
  }

  public start(videoEl: HTMLVideoElement, track?: MediaStreamTrack | null): void {
    this.videoEl = videoEl;
    if (track !== undefined) {
      const trackChanged = this.mediaTrack !== track;
      this.mediaTrack = track;
      if (trackChanged && this.workerActive) {
        this.stopCapturePipeline();
        this.syncPipelineState();
      }
    }
    if (this.running) {
      this.syncSocketAndPipeline();
      return;
    }
    this.running = true;
    this.sentSeq = 0;
    this.ackedSeq = 0;
    this.sendTimes.clear();
    this.syncSocketAndPipeline();
  }

  public updateConfig(config: CameraConfig): void {
    const prevTransport = this.config.transportMode;
    this.config = config;

    if (this.worker && this.workerActive) {
      const spec = QUALITY_PRESETS[this.config.preset];
      this.worker.postMessage({
        type: 'update',
        fps: spec.fps,
        bitrateBps: clampTcpBitrateBps(this.config.maxBitrateKbps, spec.width),
        autoRotIdx: rotationToIndex(this.autoRotation),
      });
    }

    if (prevTransport !== config.transportMode) {
      this.syncSocketAndPipeline();
    }
  }

  public setAutoRotation(rotation: 0 | 90 | 180 | 270): void {
    this.autoRotation = rotation;
    if (this.worker && this.workerActive) {
      this.worker.postMessage({
        type: 'update',
        autoRotIdx: rotationToIndex(rotation),
      });
    }
  }

  public stop(): void {
    this.running = false;
    this.stopCapturePipeline();
    this.closeSocket();
    this.videoEl = null;
    this.mediaTrack = null;
    this.viewerCount = 0;
    this.sendTimes.clear();
    this.onViewerCountChange?.(0);
  }

  private syncSocketAndPipeline(): void {
    if (!this.running || this.config.transportMode === 'webrtc') {
      this.stopCapturePipeline();
      this.closeSocket();
      if (this.viewerCount !== 0) {
        this.viewerCount = 0;
        this.onViewerCountChange?.(0);
      }
      return;
    }

    if (!this.ws) {
      this.openSocket();
    }
    this.syncPipelineState();
  }

  private syncPipelineState(): void {
    if (!this.running || this.viewerCount <= 0 || this.config.transportMode === 'webrtc') {
      this.stopCapturePipeline();
      return;
    }

    if (!this.workerUnsupported && this.mediaTrack && this.mediaTrack.readyState === 'live') {
      if (!this.worker) {
        this.startWorkerPipeline(this.mediaTrack);
      }
      return;
    }

    if (this.rvfcId === null && this.rafId === null) {
      this.scheduleNextMainThreadFrame();
    }
  }

  private startWorkerPipeline(sourceTrack: MediaStreamTrack): void {
    try {
      const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      this.workerUrl = url;
      this.worker = worker;

      const spec = QUALITY_PRESETS[this.config.preset];
      const clonedTrack = sourceTrack.clone();

      worker.onmessage = (event) => {
        const msg = event.data as {
          type?: string;
          seq?: number;
          packet?: ArrayBuffer;
        };
        if (!msg) return;

        if (msg.type === 'ready') {
          this.workerActive = true;
          this.cancelMainThreadLoop();
          return;
        }

        if (msg.type === 'unsupported') {
          this.workerUnsupported = true;
          this.terminateWorker();
          this.syncPipelineState();
          return;
        }

        if (msg.type === 'chunk' && msg.packet && typeof msg.seq === 'number') {
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
          const buffered = this.ws.bufferedAmount;
          if (buffered > EMERGENCY_DROP_ENCODED_BYTES) {
            this.worker?.postMessage({ type: 'request-keyframe' });
            this.worker?.postMessage({ type: 'buffer', buffered });
            return;
          }
          this.sentSeq = msg.seq;
          this.sendTimes.set(msg.seq, performance.now());
          this.ws.send(msg.packet);
          this.worker?.postMessage({ type: 'buffer', buffered: this.ws.bufferedAmount });
        }
      };

      worker.onerror = () => {
        this.workerUnsupported = true;
        this.terminateWorker();
        this.syncPipelineState();
      };

      worker.postMessage(
        {
          type: 'start',
          track: clonedTrack,
          fps: spec.fps,
          bitrateBps: clampTcpBitrateBps(this.config.maxBitrateKbps, spec.width),
          autoRotIdx: rotationToIndex(this.autoRotation),
        },
        [clonedTrack],
      );
    } catch {
      this.workerUnsupported = true;
      this.terminateWorker();
      this.syncPipelineState();
    }
  }

  private terminateWorker(): void {
    this.workerActive = false;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'stop' });
        this.worker.terminate();
      } catch {
        // Ignore worker termination error
      }
      this.worker = null;
    }
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
  }

  private cancelMainThreadLoop(): void {
    if (this.rvfcId !== null && this.videoEl?.cancelVideoFrameCallback) {
      this.videoEl.cancelVideoFrameCallback(this.rvfcId);
      this.rvfcId = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private closeMainEncoder(): void {
    if (this.mainEncoder) {
      try {
        if (this.mainEncoder.state !== 'closed') {
          this.mainEncoder.close();
        }
      } catch {
        // Ignore
      }
      this.mainEncoder = null;
    }
    this.mainBaseConfig = null;
    this.mainEncoderDims = '';
    this.mainEncoderRate = '';
  }

  private stopCapturePipeline(): void {
    this.terminateWorker();
    this.cancelMainThreadLoop();
    this.closeMainEncoder();
  }

  private closeSocket(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onclose = null;
      old.onerror = null;
      old.onmessage = null;
      old.close();
    }
  }

  private openSocket(): void {
    if (!this.running || this.config.transportMode === 'webrtc') return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/stream?role=camera`);
    this.ws = ws;
    this.sentSeq = 0;
    this.ackedSeq = 0;
    this.sendTimes.clear();

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          count?: number;
          seq?: number;
        };
        if (msg.type === 'tcp-viewers' && typeof msg.count === 'number') {
          const prev = this.viewerCount;
          this.viewerCount = msg.count;
          if (prev !== msg.count) {
            this.onViewerCountChange?.(msg.count);
            this.syncPipelineState();
          }
        } else if (msg.type === 'request-keyframe') {
          this.mainForceKey = true;
          this.worker?.postMessage({ type: 'request-keyframe' });
        } else if (msg.type === 'ack' && typeof msg.seq === 'number') {
          if (msg.seq > this.ackedSeq) {
            this.ackedSeq = msg.seq;
          }
          this.worker?.postMessage({
            type: 'ack',
            seq: msg.seq,
            buffered: this.ws?.bufferedAmount ?? 0,
          });
          const sentAt = this.sendTimes.get(msg.seq);
          if (sentAt !== undefined) {
            this.sendTimes.delete(msg.seq);
            const rtt = Math.round(performance.now() - sentAt);
            this.onLatencyUpdate?.(rtt);
          }
          for (const key of this.sendTimes.keys()) {
            if (key < this.ackedSeq - 16) this.sendTimes.delete(key);
          }
        }
      } catch {
        // Ignore non-JSON
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.viewerCount !== 0) {
        this.viewerCount = 0;
        this.onViewerCountChange?.(0);
      }
      this.stopCapturePipeline();
      if (this.running && this.config.transportMode !== 'webrtc') {
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), 1500);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private scheduleNextMainThreadFrame(): void {
    if (!this.running || this.viewerCount <= 0 || this.workerActive) return;
    const video = this.videoEl;
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      this.rvfcId = video.requestVideoFrameCallback((now) => {
        this.rvfcId = null;
        if (!this.running || this.viewerCount <= 0 || this.workerActive) return;
        void this.captureMainThreadFrame(now);
        this.scheduleNextMainThreadFrame();
      });
    } else {
      this.rafId = window.requestAnimationFrame((now) => {
        this.rafId = null;
        if (!this.running || this.viewerCount <= 0 || this.workerActive) return;
        void this.captureMainThreadFrame(now);
        this.scheduleNextMainThreadFrame();
      });
    }
  }

  private async captureMainThreadFrame(now: number): Promise<void> {
    const ws = this.ws;
    const video = this.videoEl;
    if (!ws || ws.readyState !== WebSocket.OPEN || !video) return;
    if (this.viewerCount <= 0) return;
    if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;

    const spec = QUALITY_PRESETS[this.config.preset];
    const minIntervalMs = (1000 / Math.max(15, spec.fps)) * 0.84;
    const elapsedSinceLastSend = now - this.lastSendAt;
    if (elapsedSinceLastSend < minIntervalMs) return;

    if (typeof VideoEncoder === 'function' && typeof VideoFrame === 'function') {
      // Pre-encode backpressure: skip frame cleanly BEFORE encoding so reference chain never breaks
      if (ws.bufferedAmount > PRE_ENCODE_BACKPRESSURE_BYTES) {
        return;
      }
      const inFlight = this.sentSeq - this.ackedSeq;
      if (inFlight >= MAX_IN_FLIGHT_H264 && elapsedSinceLastSend < ACK_STALL_TIMEOUT_MS) {
        return;
      }

      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const bitrateBps = clampTcpBitrateBps(this.config.maxBitrateKbps, spec.width);
      const dimsKey = `${vw}x${vh}`;
      const rateKey = `${spec.fps}:${bitrateBps}`;

      if (!this.mainEncoder || this.mainEncoder.state !== 'configured' || this.mainEncoderDims !== dimsKey) {
        this.closeMainEncoder();
        let chosenCfg: VideoEncoderConfig | null = null;
        for (let i = 0; i < H264_CODEC_CANDIDATES.length; i++) {
          const codec = H264_CODEC_CANDIDATES[i];
          if (vw > 1920 && !codec.endsWith('33')) continue;
          const candidate: VideoEncoderConfig = {
            codec,
            width: vw,
            height: vh,
            bitrate: bitrateBps,
            framerate: spec.fps,
            hardwareAcceleration: 'prefer-hardware',
            latencyMode: 'realtime',
            avc: { format: 'annexb' },
          };
          try {
            const support = await VideoEncoder.isConfigSupported(candidate);
            if (support.supported) {
              chosenCfg = support.config ?? candidate;
              this.mainCodecIdx = i;
              break;
            }
          } catch {
            // Try next profile
          }
        }

        if (chosenCfg) {
          this.mainEncoder = new VideoEncoder({
            output: (chunk) => {
              if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
              if (this.ws.bufferedAmount > EMERGENCY_DROP_ENCODED_BYTES) {
                this.mainForceKey = true;
                return;
              }
              const isKey = chunk.type === 'key';
              const seq = ++this.sentSeq;
              this.sendTimes.set(seq, performance.now());

              this.mainPtsUs = (this.mainPtsUs + Math.round(1_000_000 / Math.max(15, spec.fps))) >>> 0;
              const rotIdx = vw < vh ? rotationToIndex(this.autoRotation) : 0;

              const packet = new ArrayBuffer(12 + chunk.byteLength);
              const view = new DataView(packet);
              view.setUint8(0, MAGIC_H264);
              view.setUint8(1, (isKey ? 1 : 0) | ((rotIdx & 0x03) << 1));
              view.setUint8(2, this.mainCodecIdx);
              view.setUint8(3, 0);
              view.setUint32(4, seq, false);
              view.setUint32(8, this.mainPtsUs, false);
              chunk.copyTo(new Uint8Array(packet, 12));
              this.ws.send(packet);
            },
            error: () => {
              this.closeMainEncoder();
              this.mainForceKey = true;
            },
          });
          this.mainEncoder.configure(chosenCfg);
          this.mainBaseConfig = chosenCfg;
          this.mainEncoderDims = dimsKey;
          this.mainEncoderRate = rateKey;
          this.mainLastReconfigAt = now;
          this.mainForceKey = true;
          this.mainFrameCount = 0;
        }
      } else if (
        this.mainEncoderRate !== rateKey &&
        this.mainBaseConfig &&
        now - this.mainLastReconfigAt >= 350
      ) {
        try {
          const updated: VideoEncoderConfig = {
            ...this.mainBaseConfig,
            bitrate: bitrateBps,
            framerate: spec.fps,
          };
          this.mainEncoder.configure(updated);
          this.mainBaseConfig = updated;
          this.mainEncoderRate = rateKey;
          this.mainLastReconfigAt = now;
        } catch {
          this.mainEncoderRate = rateKey;
        }
      }

      if (this.mainEncoder && this.mainEncoder.state === 'configured') {
        if (this.mainEncoder.encodeQueueSize > 2) return;
        const frame = new VideoFrame(video, { timestamp: Math.round(now * 1000) });
        try {
          const keyInterval = Math.max(60, Math.round(spec.fps * 3));
          const isKey = this.mainForceKey || this.mainFrameCount % keyInterval === 0;
          this.mainForceKey = false;
          this.mainFrameCount++;
          this.lastSendAt = now;
          this.mainEncoder.encode(frame, { keyFrame: isKey });
        } finally {
          frame.close();
        }
        return;
      }
    }

    // Legacy JPEG fallback (only for older browsers without WebCodecs VideoEncoder)
    if (this.encodingJpeg || ws.bufferedAmount > 140_000) return;
    const inFlight = this.sentSeq - this.ackedSeq;
    if (inFlight >= MAX_IN_FLIGHT_JPEG && elapsedSinceLastSend < ACK_STALL_TIMEOUT_MS) return;

    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    }
    const ctx = this.ctx;
    if (!ctx) return;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const maxLongSide = Math.min(1920, Math.max(spec.width, spec.height));
    const scale = Math.min(1, maxLongSide / Math.max(vw, vh));
    const targetW = Math.max(2, Math.round((vw * scale) / 2) * 2);
    const targetH = Math.max(2, Math.round((vh * scale) / 2) * 2);

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    ctx.drawImage(video, 0, 0, targetW, targetH);

    this.encodingJpeg = true;
    this.lastSendAt = now;
    const rotIdx = vw < vh ? rotationToIndex(this.autoRotation) : 0;

    this.canvas.toBlob(
      (blob) => {
        this.encodingJpeg = false;
        if (!blob || !this.running) return;
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        if (this.ws.bufferedAmount > 200_000) return;

        const seq = ++this.sentSeq;
        this.sendTimes.set(seq, performance.now());

        const header = new ArrayBuffer(8);
        const view = new DataView(header);
        view.setUint8(0, MAGIC_JPEG);
        view.setUint8(1, (rotIdx & 0x03) << 1);
        view.setUint16(2, 0, false);
        view.setUint32(4, seq, false);
        this.ws.send(new Blob([header, blob]));
      },
      'image/jpeg',
      0.8,
    );
  }
}

export class TcpStreamReceiver {
  private ws: WebSocket | null = null;
  private decoder: VideoDecoder | null = null;
  private configuredCodec = '';
  private needsKeyFrame = true;
  private lastKeyFrameReqAt = 0;
  private lastH264Seq = 0;
  private packetAutoRotation: 0 | 90 | 180 | 270 = 0;

  private running = false;
  private decodingJpeg = false;
  private pendingJpeg: { seq: number; rot: 0 | 90 | 180 | 270; bytes: ArrayBuffer } | null = null;
  private reconnectTimer: number | null = null;
  private statsTimer: number | null = null;
  private framesInWindow = 0;
  private bytesInWindow = 0;
  private windowStart = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private activeCodecLabel = 'H.264 HW (TCP)';
  private firstFrameFired = false;

  constructor(
    private role: 'obs' | 'control',
    private getCanvas: () => HTMLCanvasElement | null,
    private callbacks: {
      onFirstFrame?: () => void;
      onStats?: (stats: StreamStats) => void;
      onDisconnect?: () => void;
    },
  ) {}

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.firstFrameFired = false;
    this.framesInWindow = 0;
    this.bytesInWindow = 0;
    this.needsKeyFrame = true;
    this.lastH264Seq = 0;
    this.windowStart = performance.now();
    this.openSocket();

    this.statsTimer = window.setInterval(() => {
      const now = performance.now();
      const dtSec = Math.max(0.1, (now - this.windowStart) / 1000);
      const fps = Math.round(this.framesInWindow / dtSec);
      const bitrateKbps = Math.round((this.bytesInWindow * 8) / (dtSec * 1000));
      this.framesInWindow = 0;
      this.bytesInWindow = 0;
      this.windowStart = now;

      if (this.lastWidth > 0) {
        this.callbacks.onStats?.({
          width: this.lastWidth,
          height: this.lastHeight,
          fps,
          bitrateKbps,
          rttMs: null,
          packetsLost: 0,
          codec: this.activeCodecLabel,
          connectionState: 'connected',
          iceState: 'tcp-tunnel',
          updatedAt: Date.now(),
        });
      }
    }, 1500);
  }

  public stop(): void {
    this.running = false;
    this.pendingJpeg = null;
    this.closeDecoder();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onclose = null;
      old.onerror = null;
      old.onmessage = null;
      old.close();
    }
  }

  private closeDecoder(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // Ignore
      }
      this.decoder = null;
    }
    this.configuredCodec = '';
    this.needsKeyFrame = true;
  }

  private requestKeyFrame(): void {
    const now = performance.now();
    if (now - this.lastKeyFrameReqAt < 250) return;
    this.lastKeyFrameReqAt = now;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'request-keyframe' }));
    }
  }

  private sendAck(seq: number): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'ack', seq }));
    }
  }

  private renderSourceToCanvas(
    source: CanvasImageSource,
    srcW: number,
    srcH: number,
    autoRot: 0 | 90 | 180 | 270,
  ): void {
    const canvas = this.getCanvas();
    if (!canvas) return;

    // Only swap dimensions for iOS Portrait-Lock tilt; manual user rotation (e.g. 180°)
    // is applied in 0ms on the PC GPU via CSS transform in buildVideoStyle!
    const swap = autoRot === 90 || autoRot === 270;
    const outW = swap ? srcH : srcW;
    const outH = swap ? srcW : srcH;

    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }

    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (ctx) {
      if (autoRot === 0) {
        ctx.drawImage(source, 0, 0);
      } else {
        ctx.save();
        ctx.translate(outW / 2, outH / 2);
        ctx.rotate((autoRot * Math.PI) / 180);
        ctx.drawImage(source, -srcW / 2, -srcH / 2);
        ctx.restore();
      }
    }

    this.lastWidth = outW;
    this.lastHeight = outH;
    this.framesInWindow++;
    if (!this.firstFrameFired) {
      this.firstFrameFired = true;
      this.callbacks.onFirstFrame?.();
    }
  }

  private openSocket(): void {
    if (!this.running) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/stream?role=${this.role}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.needsKeyFrame = true;
    this.lastH264Seq = 0;

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength <= 8) return;
      const buf = event.data;
      this.bytesInWindow += buf.byteLength;
      const view = new DataView(buf);
      const magic = view.getUint8(0);

      if (magic === MAGIC_H264 && buf.byteLength > 12) {
        const flags = view.getUint8(1);
        const isKey = (flags & 1) === 1;
        const autoRot = indexToRotation(flags >> 1);
        const codecIdx = view.getUint8(2);
        const seq = view.getUint32(4, false);
        const timestampUs = view.getUint32(8, false);
        const payload = new Uint8Array(buf, 12);

        this.handleH264Packet(seq, isKey, autoRot, codecIdx, timestampUs, payload);
        return;
      }

      if (magic === MAGIC_JPEG) {
        const flags = view.getUint8(1);
        const autoRot = indexToRotation(flags >> 1);
        const seq = view.getUint32(4, false);
        this.activeCodecLabel = 'MJPEG (TCP)';
        this.pendingJpeg = { seq, rot: autoRot, bytes: buf.slice(8) };
        void this.drainJpegDecode();
        return;
      }

      const seq = view.getUint32(0, false);
      this.activeCodecLabel = 'MJPEG (TCP)';
      this.pendingJpeg = { seq, rot: 0, bytes: buf.slice(4) };
      void this.drainJpegDecode();
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.closeDecoder();
      this.callbacks.onDisconnect?.();
      if (this.running) {
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), 1200);
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private handleH264Packet(
    seq: number,
    isKey: boolean,
    autoRot: 0 | 90 | 180 | 270,
    codecIdx: number,
    timestampUs: number,
    payload: Uint8Array,
  ): void {
    this.sendAck(seq);

    if (typeof VideoDecoder !== 'function') {
      return;
    }

    if (!isKey && this.lastH264Seq > 0 && seq !== this.lastH264Seq + 1) {
      this.needsKeyFrame = true;
    }

    if (this.needsKeyFrame && !isKey) {
      this.requestKeyFrame();
      return;
    }

    this.packetAutoRotation = autoRot;

    if (isKey) {
      const spsCodec = extractAvcCodecFromAnnexB(payload);
      const fallbackCodec = H264_CODEC_CANDIDATES[codecIdx] ?? H264_CODEC_CANDIDATES[1];
      const targetCodec = spsCodec || fallbackCodec;

      if (!this.decoder || this.decoder.state !== 'configured' || this.configuredCodec !== targetCodec) {
        this.closeDecoder();
        try {
          this.decoder = new VideoDecoder({
            output: (frame) => {
              try {
                if (!this.running) return;
                const fw = frame.displayWidth || frame.codedWidth;
                const fh = frame.displayHeight || frame.codedHeight;
                this.renderSourceToCanvas(frame, fw, fh, this.packetAutoRotation);
              } finally {
                frame.close();
              }
            },
            error: () => {
              this.closeDecoder();
              this.requestKeyFrame();
            },
          });

          this.decoder.configure({
            codec: targetCodec,
            optimizeForLatency: true,
            hardwareAcceleration: 'prefer-hardware',
          });
          this.configuredCodec = targetCodec;
          this.activeCodecLabel = targetCodec.startsWith('avc1.64')
            ? 'H.264 High HW (TCP)'
            : 'H.264 HW (TCP)';
        } catch {
          this.closeDecoder();
          return;
        }
      }

      this.needsKeyFrame = false;
    }

    if (!this.decoder || this.decoder.state !== 'configured') {
      this.needsKeyFrame = true;
      this.requestKeyFrame();
      return;
    }

    try {
      this.lastH264Seq = seq;
      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: timestampUs,
        data: payload,
      });
      this.decoder.decode(chunk);
    } catch {
      this.needsKeyFrame = true;
      this.requestKeyFrame();
    }
  }

  private async drainJpegDecode(): Promise<void> {
    if (this.decodingJpeg || !this.pendingJpeg || !this.running) return;
    const packet = this.pendingJpeg;
    this.pendingJpeg = null;
    this.decodingJpeg = true;

    try {
      const blob = new Blob([packet.bytes], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(blob);
      try {
        this.renderSourceToCanvas(bitmap, bitmap.width, bitmap.height, packet.rot);
      } finally {
        bitmap.close();
      }
      this.sendAck(packet.seq);
    } catch {
      // Ignore corrupt frame
    } finally {
      this.decodingJpeg = false;
      if (this.pendingJpeg && this.running) {
        void this.drainJpegDecode();
      }
    }
  }
}
