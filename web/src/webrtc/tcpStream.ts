import { QUALITY_PRESETS, type CameraConfig, type StreamStats } from '@shared/protocol';
import {
  ACK_STALL_TIMEOUT_MS,
  clampTcpBitrateBps,
  EMERGENCY_DROP_ENCODED_BYTES,
  extractAvcCodecFromAnnexB,
  H264_CODEC_CANDIDATES,
  indexToRotation,
  MAGIC_H264,
  MAGIC_JPEG,
  MAX_IN_FLIGHT_H264,
  MAX_IN_FLIGHT_JPEG,
  PRE_ENCODE_BACKPRESSURE_BYTES,
  rotationToIndex,
  TCP_ENCODER_WORKER_SCRIPT,
} from './tcpProtocol';

export class TcpStreamSender {
  private ws: WebSocket | null = null;
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private workerActive = false;
  private workerUnsupported = false;

  // Main-thread fallback state (used only if Worker MediaStreamTrackProcessor is unavailable)
  private mainEncoder: VideoEncoder | null = null;
  private mainBaseConfig: VideoEncoderConfig | null = null;
  private mainEncoderDims = '';
  private mainEncoderRate = '';
  private mainLastReconfigAt = 0;
  private mainCodecIdx = 1;
  private mainForceKey = true;
  private mainFrameCount = 0;
  private mainPtsUs = 0;
  private mainMetaRotIdx = 0;
  private mainMetaFlip = false;
  private mainHasMetaOrientation = false;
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
  private fallbackSensorRot: 0 | 90 | 180 | 270 = 0;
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
        fallbackRotIdx: rotationToIndex(this.fallbackSensorRot),
      });
    }

    if (prevTransport !== config.transportMode) {
      this.syncSocketAndPipeline();
    }
  }

  public setAutoRotation(
    rotation: 0 | 90 | 180 | 270,
    fallbackSensorRot?: 0 | 90 | 180 | 270,
  ): void {
    this.autoRotation = rotation;
    if (fallbackSensorRot !== undefined) {
      this.fallbackSensorRot = fallbackSensorRot;
    }
    if (this.worker && this.workerActive) {
      this.worker.postMessage({
        type: 'update',
        autoRotIdx: rotationToIndex(rotation),
        fallbackRotIdx: rotationToIndex(this.fallbackSensorRot),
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
    // Run zero frame callbacks, zero cloned tracks, and zero workers while WebRTC handles streaming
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
      const blob = new Blob([TCP_ENCODER_WORKER_SCRIPT], { type: 'application/javascript' });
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
          fallbackRotIdx: rotationToIndex(this.fallbackSensorRot),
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
    this.mainHasMetaOrientation = false;
    this.mainMetaRotIdx = 0;
    this.mainMetaFlip = false;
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
            output: (chunk, metadata) => {
              if (!this.running || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
              if (this.ws.bufferedAmount > EMERGENCY_DROP_ENCODED_BYTES) {
                this.mainForceKey = true;
                return;
              }
              const dcfg = metadata?.decoderConfig as
                | (VideoDecoderConfig & { rotation?: number; flip?: boolean })
                | undefined;
              if (dcfg) {
                if (typeof dcfg.rotation === 'number') {
                  const norm = (((Math.round(dcfg.rotation / 90) * 90) % 360) + 360) % 360;
                  this.mainMetaRotIdx = rotationToIndex(norm as 0 | 90 | 180 | 270);
                  this.mainHasMetaOrientation = true;
                }
                if (typeof dcfg.flip === 'boolean') {
                  this.mainMetaFlip = dcfg.flip;
                }
              }

              const isKey = chunk.type === 'key';
              const seq = ++this.sentSeq;
              this.sendTimes.set(seq, performance.now());

              this.mainPtsUs = (this.mainPtsUs + Math.round(1_000_000 / Math.max(15, spec.fps))) >>> 0;
              const intrinsicRotIdx = this.mainHasMetaOrientation ? this.mainMetaRotIdx : 0;
              const intrinsicFlip = this.mainHasMetaOrientation ? this.mainMetaFlip : false;

              const packet = new ArrayBuffer(12 + chunk.byteLength);
              const view = new DataView(packet);
              view.setUint8(0, MAGIC_H264);
              view.setUint8(
                1,
                (isKey ? 1 : 0) | ((intrinsicRotIdx & 0x03) << 1) | (intrinsicFlip ? 0x08 : 0),
              );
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
        view.setUint8(1, 0);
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
  private lastRawPtsUs = -1;
  private ptsEpochOffsetUs = 0;
  private packetIntrinsicRot: 0 | 90 | 180 | 270 = 0;
  private packetIntrinsicFlip = false;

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
    this.lastRawPtsUs = -1;
    this.ptsEpochOffsetUs = 0;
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
    intrinsicRot: 0 | 90 | 180 | 270,
    intrinsicFlip = false,
  ): void {
    const canvas = this.getCanvas();
    if (!canvas) return;

    // Normalize hardware sensor orientation (from WebCodecs decoderConfig.rotation / flip)
    // so <canvas> has the exact same portrait/landscape orientation as Safari's <video> and WebRTC!
    let effRot = intrinsicRot;
    if ((effRot === 90 || effRot === 270) && srcW < srcH) {
      // Already transposed into portrait by the encoder
      effRot = 0;
    }

    const swap = effRot === 90 || effRot === 270;
    const outW = swap ? srcH : srcW;
    const outH = swap ? srcW : srcH;

    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }

    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (ctx) {
      if (effRot === 0 && !intrinsicFlip) {
        ctx.drawImage(source, 0, 0);
      } else {
        ctx.save();
        ctx.translate(outW / 2, outH / 2);
        if (effRot !== 0) {
          ctx.rotate((effRot * Math.PI) / 180);
        }
        if (intrinsicFlip) {
          ctx.scale(-1, 1);
        }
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
    this.lastRawPtsUs = -1;
    this.ptsEpochOffsetUs = 0;

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength <= 8) return;
      const buf = event.data;
      this.bytesInWindow += buf.byteLength;
      const view = new DataView(buf);
      const magic = view.getUint8(0);

      if (magic === MAGIC_H264 && buf.byteLength > 12) {
        const flags = view.getUint8(1);
        const isKey = (flags & 1) === 1;
        const intrinsicRot = indexToRotation(flags >> 1);
        const intrinsicFlip = (flags & 0x08) !== 0;
        const codecIdx = view.getUint8(2);
        const seq = view.getUint32(4, false);
        const timestampUs = view.getUint32(8, false);
        const payload = new Uint8Array(buf, 12);

        this.handleH264Packet(seq, isKey, intrinsicRot, intrinsicFlip, codecIdx, timestampUs, payload);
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
    intrinsicRot: 0 | 90 | 180 | 270,
    intrinsicFlip: boolean,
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

    this.packetIntrinsicRot = intrinsicRot;
    this.packetIntrinsicFlip = intrinsicFlip;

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
                this.renderSourceToCanvas(
                  frame,
                  fw,
                  fh,
                  this.packetIntrinsicRot,
                  this.packetIntrinsicFlip,
                );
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
      if (
        this.lastRawPtsUs >= 0 &&
        timestampUs < this.lastRawPtsUs &&
        this.lastRawPtsUs - timestampUs > 0x8000_0000
      ) {
        this.ptsEpochOffsetUs += 0x1_0000_0000;
      }
      this.lastRawPtsUs = timestampUs;
      const monotonicPtsUs = this.ptsEpochOffsetUs + timestampUs;

      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: monotonicPtsUs,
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
