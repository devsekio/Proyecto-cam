import type { CSSProperties } from 'react';
import type { StreamStats, VisualConfig } from '@shared/protocol';
import type { SignalingClient } from './signalingClient';

export function createLocalPeerConnection(): RTCPeerConnection {
  // Empty iceServers ensures 100% local LAN/Wi-Fi/USB peer-to-peer streaming with zero internet dependency
  return new RTCPeerConnection({
    iceServers: [],
    bundlePolicy: 'max-bundle',
  });
}

export interface AcceptOfferOptions {
  fromId: string;
  sdp: RTCSessionDescriptionInit;
  signaling: SignalingClient;
  onPeerCreated: (pc: RTCPeerConnection) => void;
  getVideoEl: () => HTMLVideoElement | null;
  pendingIce: RTCIceCandidateInit[];
  onIceFailed: () => void;
  onTrack?: (track: MediaStreamTrack, stream: MediaStream) => void;
  isStale?: () => boolean;
}

export async function acceptIncomingVideoOffer({
  fromId,
  sdp,
  signaling,
  onPeerCreated,
  getVideoEl,
  pendingIce,
  onIceFailed,
  onTrack,
  isStale,
}: AcceptOfferOptions): Promise<RTCPeerConnection> {
  const pc = createLocalPeerConnection();
  onPeerCreated(pc);

  pc.ontrack = (event) => {
    if (isStale?.()) return;
    const stream = event.streams[0] || new MediaStream([event.track]);
    const videoEl = getVideoEl();
    if (videoEl) {
      videoEl.srcObject = stream;
      void videoEl.play().catch(() => undefined);
    }
    onTrack?.(event.track, stream);
  };

  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') {
      onIceFailed();
    }
  };

  let answerSent = false;
  const localIceBuffer: RTCIceCandidateInit[] = [];

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      const cand = event.candidate.toJSON();
      if (answerSent) {
        signaling.send({
          type: 'rtc-ice',
          targetId: fromId,
          candidate: cand,
        });
      } else {
        localIceBuffer.push(cand);
      }
    }
  };

  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  if (isStale?.()) {
    pc.close();
    return pc;
  }
  const queued = pendingIce.splice(0, pendingIce.length);
  for (const cand of queued) {
    await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => undefined);
  }

  const answer = await pc.createAnswer();
  if (isStale?.()) {
    pc.close();
    return pc;
  }
  await pc.setLocalDescription(answer);
  if (isStale?.()) {
    pc.close();
    return pc;
  }

  signaling.send({
    type: 'rtc-answer',
    targetId: fromId,
    sdp: pc.localDescription ?? answer,
  });
  answerSent = true;
  for (const cand of localIceBuffer) {
    signaling.send({
      type: 'rtc-ice',
      targetId: fromId,
      candidate: cand,
    });
  }

  return pc;
}

function scoreH264Codec(sdpFmtpLine?: string): number {
  if (!sdpFmtpLine) return 50;
  const fmtp = sdpFmtpLine.toLowerCase();
  const modeBonus = fmtp.includes('packetization-mode=1') ? 0 : 15;
  const match = fmtp.match(/profile-level-id=([0-9a-f]{4})([0-9a-f]{2})/);
  if (!match) return 40 + modeBonus;

  const profileIop = match[1];
  // Prefer Constrained High (640c: CABAC + 8x8 DCT + zero B-frames) and Constrained Baseline (42e0: zero B-frames)
  // for lowest Wi-Fi jitter and 100% Apple VideoToolbox hardware acceleration
  if (profileIop === '640c') return 0 + modeBonus;
  if (profileIop.startsWith('64')) return 5 + modeBonus;
  if (profileIop === '42e0' || profileIop === '4200') return 10 + modeBonus;
  if (profileIop.startsWith('4d')) return 12 + modeBonus;
  return 25 + modeBonus;
}

export function preferH264Codec(pc: RTCPeerConnection): void {
  if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) {
    return;
  }
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps?.codecs?.length) return;

  const h264Codecs = caps.codecs
    .filter((c) => c.mimeType.toLowerCase() === 'video/h264')
    .sort((a, b) => scoreH264Codec(a.sdpFmtpLine) - scoreH264Codec(b.sdpFmtpLine));

  if (h264Codecs.length === 0) return;

  // Keep RTX/RED/ULPFEC right alongside H264 so packet-loss retransmission over Wi-Fi works seamlessly
  const auxCodecs = caps.codecs.filter((c) => {
    const mime = c.mimeType.toLowerCase();
    return mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec';
  });

  const preferredSet = new Set([...h264Codecs, ...auxCodecs]);
  const rest = caps.codecs.filter((c) => !preferredSet.has(c));

  for (const transceiver of pc.getTransceivers()) {
    if (
      transceiver.sender.track?.kind === 'video' &&
      typeof transceiver.setCodecPreferences === 'function'
    ) {
      try {
        transceiver.setCodecPreferences([...h264Codecs, ...auxCodecs, ...rest]);
      } catch {
        // Fallback silently if browser rejects codec preference order
      }
    }
  }
}

export interface VideoSenderTuning {
  maxBitrateKbps: number;
  maxFramerate?: number;
  lowPowerPreview?: boolean;
}

export async function applyVideoBitrate(
  pc: RTCPeerConnection,
  maxBitrateKbpsOrTuning: number | VideoSenderTuning,
): Promise<void> {
  const tuning: VideoSenderTuning =
    typeof maxBitrateKbpsOrTuning === 'number'
      ? { maxBitrateKbps: maxBitrateKbpsOrTuning }
      : maxBitrateKbpsOrTuning;

  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0];

      if (tuning.lowPowerPreview) {
        params.degradationPreference = 'maintain-framerate';
        enc.maxBitrate = Math.min(1200, Math.max(600, tuning.maxBitrateKbps)) * 1000;
        enc.scaleResolutionDownBy = 2;
        enc.maxFramerate = 15;
      } else {
        // CRITICAL FOR WI-FI FLUIDITY: 'maintain-framerate' keeps 30/60 FPS locked and prevents
        // WebRTC from slashing FPS down to 5-12fps when Wi-Fi airtime fluctuates.
        params.degradationPreference = 'maintain-framerate';
        enc.maxBitrate = Math.max(1200, tuning.maxBitrateKbps) * 1000;
        enc.scaleResolutionDownBy = 1;
        if (tuning.maxFramerate && tuning.maxFramerate > 0) {
          enc.maxFramerate = tuning.maxFramerate;
        }
      }

      await sender.setParameters(params);
    } catch {
      // Fallback with minimal fields if browser rejects extended parameters
      try {
        const fallbackParams = sender.getParameters();
        if (!fallbackParams.encodings || fallbackParams.encodings.length === 0) {
          fallbackParams.encodings = [{}];
        }
        fallbackParams.encodings[0].maxBitrate =
          (tuning.lowPowerPreview
            ? Math.min(1200, Math.max(600, tuning.maxBitrateKbps))
            : Math.max(1200, tuning.maxBitrateKbps)) * 1000;
        await sender.setParameters(fallbackParams);
      } catch {
        // Ignore if browser rejects parameter update
      }
    }
  }
}

export interface StatsTracker {
  lastBytes: number;
  lastTimestamp: number;
}

export async function collectInboundVideoStats(
  pc: RTCPeerConnection,
  tracker: StatsTracker,
): Promise<StreamStats> {
  const report = await pc.getStats();
  let width = 0;
  let height = 0;
  let fps = 0;
  let bitrateKbps = 0;
  let packetsLost = 0;
  let rttMs: number | null = null;
  let codecId: string | undefined;
  let codec = '—';

  const codecs = new Map<string, string>();

  report.forEach((stat) => {
    if (stat.type === 'codec' && typeof stat.mimeType === 'string') {
      const base = stat.mimeType.replace('video/', '').toUpperCase();
      const fmtp = typeof stat.sdpFmtpLine === 'string' ? stat.sdpFmtpLine.toLowerCase() : '';
      const isHigh = base === 'H264' && fmtp.includes('profile-level-id=64');
      codecs.set(stat.id, isHigh ? 'H.264 High HW' : base === 'H264' ? 'H.264 HW' : base);
    }
    if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
      width = Number(stat.frameWidth || 0);
      height = Number(stat.frameHeight || 0);
      fps = Math.round(Number(stat.framesPerSecond || 0));
      packetsLost = Number(stat.packetsLost || 0);
      codecId = stat.codecId;

      const bytes = Number(stat.bytesReceived || 0);
      const ts = Number(stat.timestamp || 0);
      if (tracker.lastTimestamp > 0 && ts > tracker.lastTimestamp && bytes >= tracker.lastBytes) {
        const dtSec = (ts - tracker.lastTimestamp) / 1000;
        bitrateKbps = Math.round(((bytes - tracker.lastBytes) * 8) / (dtSec * 1000));
      }
      tracker.lastBytes = bytes;
      tracker.lastTimestamp = ts;
    }
    if (
      stat.type === 'candidate-pair' &&
      (stat.state === 'succeeded' || stat.nominated) &&
      typeof stat.currentRoundTripTime === 'number'
    ) {
      rttMs = Math.round(stat.currentRoundTripTime * 1000);
    }
  });

  if (codecId && codecs.has(codecId)) {
    codec = codecs.get(codecId) || '—';
  }

  return {
    width,
    height,
    fps,
    bitrateKbps,
    rttMs,
    packetsLost,
    codec,
    connectionState: pc.connectionState,
    iceState: pc.iceConnectionState,
    updatedAt: Date.now(),
  };
}

export function buildVideoStyle(
  visual: VisualConfig,
  extraZoom = 1,
  skipRotation = false,
  autoRotation: 0 | 90 | 180 | 270 = 0,
  stageKind: 'box-16-9' | 'obs-viewport' = 'box-16-9',
): CSSProperties {
  const scaleX = visual.mirrorX ? -1 : 1;
  const scaleY = visual.flipY ? -1 : 1;
  const totalZoom = Math.max(1, Number((visual.digitalZoom * extraZoom).toFixed(2)));
  const effectiveRotation = skipRotation
    ? 0
    : visual.rotation !== 0
      ? visual.rotation
      : autoRotation;

  const isQuarterTurn = effectiveRotation === 90 || effectiveRotation === 270;
  const transforms: string[] = [];

  if (isQuarterTurn) {
    // Center the swapped pre-rotation box so after rotating 90°/270° it fills 100% of the 16:9 stage
    // instead of shrinking to 31.6% area inside an unswapped box.
    if (visual.panX !== 0 || visual.panY !== 0) {
      transforms.push(
        `translate(calc(-50% + ${visual.panX}%), calc(-50% + ${visual.panY}%))`,
      );
    } else {
      transforms.push('translate(-50%, -50%)');
    }
    if (scaleX !== 1 || scaleY !== 1 || totalZoom !== 1) {
      transforms.push(`scale(${scaleX * totalZoom}, ${scaleY * totalZoom})`);
    }
    transforms.push(`rotate(${effectiveRotation}deg)`);
  } else {
    if (visual.panX !== 0 || visual.panY !== 0) {
      transforms.push(`translate(${visual.panX}%, ${visual.panY}%)`);
    }
    if (scaleX !== 1 || scaleY !== 1 || totalZoom !== 1) {
      transforms.push(`scale(${scaleX * totalZoom}, ${scaleY * totalZoom})`);
    }
    if (effectiveRotation !== 0) {
      transforms.push(`rotate(${effectiveRotation}deg)`);
    }
  }

  const hasColorFilter =
    visual.brightness !== 100 || visual.contrast !== 100 || visual.saturation !== 100;

  const boxGeometry: CSSProperties = isQuarterTurn
    ? stageKind === 'obs-viewport'
      ? {
          position: 'absolute',
          top: '50%',
          left: '50%',
          width: '100vh',
          height: '100vw',
        }
      : {
          position: 'absolute',
          top: '50%',
          left: '50%',
          width: '56.25%',
          height: '177.7778%',
        }
    : {
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
      };

  return {
    ...boxGeometry,
    objectFit: visual.objectFit,
    transform: transforms.length > 0 ? transforms.join(' ') : undefined,
    filter: hasColorFilter
      ? `brightness(${visual.brightness}%) contrast(${visual.contrast}%) saturate(${visual.saturation}%)`
      : undefined,
  };
}
