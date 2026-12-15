// Binary frame headers & off-thread WebCodecs H.264 Worker for the TCP fallback tunnel (/stream)

export const MAGIC_H264 = 0x48; // 'H' - WebCodecs Hardware H.264 Annex-B packet (12-byte header)
export const MAGIC_JPEG = 0x4a; // 'J' - Legacy JPEG packet (8-byte header)

// Allow up to 12 H.264 delta frames in flight so 30/60fps is never capped by Wi-Fi round-trip ACK latency
export const MAX_IN_FLIGHT_H264 = 12;
export const MAX_IN_FLIGHT_JPEG = 2;
export const ACK_STALL_TIMEOUT_MS = 180;

// Drop raw input frames BEFORE encoding when socket has >180KB queued, preserving H.264 reference chain
export const PRE_ENCODE_BACKPRESSURE_BYTES = 180_000;
// Only drop an already-encoded chunk as a last resort (>1.4MB) to avoid triggering IDR keyframe storms
export const EMERGENCY_DROP_ENCODED_BYTES = 1_400_000;

// Prioritize Constrained High (640c) and Constrained Baseline (42e0/4200):
// constraint_set1_flag=1 disables B-frame reordering in Apple VideoToolbox for zero latency & smooth Wi-Fi pacing
export const H264_CODEC_CANDIDATES = [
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

export function rotationToIndex(rot: 0 | 90 | 180 | 270): number {
  if (rot === 90) return 1;
  if (rot === 180) return 2;
  if (rot === 270) return 3;
  return 0;
}

export function indexToRotation(idx: number): 0 | 90 | 180 | 270 {
  const m = idx & 0x03;
  if (m === 1) return 90;
  if (m === 2) return 180;
  if (m === 3) return 270;
  return 0;
}

export function clampTcpBitrateBps(maxBitrateKbps: number, width: number): number {
  const capKbps = width > 1920 ? 11000 : width > 1280 ? 7500 : 4800;
  return Math.max(1200, Math.min(capKbps, maxBitrateKbps)) * 1000;
}

export function extractAvcCodecFromAnnexB(data: Uint8Array): string | null {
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

export const TCP_ENCODER_WORKER_SCRIPT = `
const MAGIC_H264 = 0x48;
const CODECS = ${JSON.stringify(H264_CODEC_CANDIDATES)};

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
let fallbackRotIdx = 0;
let metaRotIdx = 0;
let metaFlip = false;
let hasMetaOrientation = false;
let framePropRotIdx = 0;
let framePropFlip = false;
let hasFramePropOrientation = false;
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

function rotDegreesToIdx(deg) {
  const norm = (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
  if (norm === 90) return 1;
  if (norm === 180) return 2;
  if (norm === 270) return 3;
  return 0;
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
  hasMetaOrientation = false;
  metaRotIdx = 0;
  metaFlip = false;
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
    if (typeof msg.fallbackRotIdx === 'number') fallbackRotIdx = msg.fallbackRotIdx;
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
    fallbackRotIdx = msg.fallbackRotIdx || 0;
    hasFramePropOrientation = false;
    framePropRotIdx = 0;
    framePropFlip = false;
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

        if (wsBufferedBytes > ${PRE_ENCODE_BACKPRESSURE_BYTES}) {
          continue;
        }

        const inFlight = seq - ackedSeq;
        if (inFlight >= ${MAX_IN_FLIGHT_H264} && now - lastEncodeMs < ${ACK_STALL_TIMEOUT_MS}) {
          continue;
        }

        const visW = frame.visibleRect && frame.visibleRect.width ? frame.visibleRect.width : 0;
        const visH = frame.visibleRect && frame.visibleRect.height ? frame.visibleRect.height : 0;
        const fw = visW || frame.displayWidth || frame.codedWidth;
        const fh = visH || frame.displayHeight || frame.codedHeight;
        if (!fw || !fh) continue;

        if (typeof frame.rotation === 'number') {
          framePropRotIdx = rotDegreesToIdx(frame.rotation);
          hasFramePropOrientation = true;
        }
        if (typeof frame.flip === 'boolean') {
          framePropFlip = frame.flip;
        }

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
            output: (chunk, metadata) => {
              if (!running) return;
              const dcfg = metadata && metadata.decoderConfig;
              if (dcfg) {
                if (typeof dcfg.rotation === 'number') {
                  metaRotIdx = rotDegreesToIdx(dcfg.rotation);
                  hasMetaOrientation = true;
                }
                if (typeof dcfg.flip === 'boolean') {
                  metaFlip = dcfg.flip;
                }
              }

              const isKey = chunk.type === 'key';
              const curSeq = ++seq;
              const intrinsicRotIdx = hasMetaOrientation
                ? metaRotIdx
                : hasFramePropOrientation
                  ? framePropRotIdx
                  : fw > fh
                    ? fallbackRotIdx
                    : 0;
              const intrinsicFlip = hasMetaOrientation
                ? metaFlip
                : hasFramePropOrientation
                  ? framePropFlip
                  : false;

              syntheticPtsUs = (syntheticPtsUs + Math.round(1000000 / Math.max(15, targetFps))) >>> 0;

              const packet = new ArrayBuffer(12 + chunk.byteLength);
              const view = new DataView(packet);
              view.setUint8(0, MAGIC_H264);
              view.setUint8(
                1,
                (isKey ? 1 : 0) | ((intrinsicRotIdx & 0x03) << 1) | (intrinsicFlip ? 0x08 : 0),
              );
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
