import { useCallback, useEffect, useRef, useState } from 'react';
import { BatteryCharging, Camera, Leaf, Moon, ShieldAlert, SwitchCamera } from 'lucide-react';
import {
  DEFAULT_CAMERA_CONFIG,
  QUALITY_PRESETS,
  type CameraCapabilities,
  type CameraConfig,
  type ClientRole,
  type WsServerMessage,
} from '@shared/protocol';
import { SignalingClient } from '../webrtc/signalingClient';
import {
  applyVideoBitrate,
  createLocalPeerConnection,
  preferH264Codec,
} from '../webrtc/rtcHelpers';
import { TcpStreamSender } from '../webrtc/tcpStream';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
}

interface ManagedPeer {
  pc: RTCPeerConnection;
  role: ClientRole;
  fullQuality: boolean;
  disconnectTimer: number | null;
}

const AUTO_ECO_INITIAL_MS = 12_000;
const AUTO_ECO_REWAKE_MS = 15_000;

function isAppleTouchDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

function readUiOrientationAngle(): 0 | 90 | 180 | 270 {
  const orientType = screen.orientation?.type;
  if (orientType === 'portrait-primary') return 0;
  if (orientType === 'portrait-secondary') return 180;
  if (orientType === 'landscape-primary') return 90;
  if (orientType === 'landscape-secondary') return 270;

  const winOrient = (window as Window & { orientation?: number }).orientation;
  if (typeof winOrient === 'number' && Number.isFinite(winOrient)) {
    const norm = (((Math.round(winOrient / 90) * 90) % 360) + 360) % 360;
    if (norm === 90 || norm === 180 || norm === 270) return norm;
    return 0;
  }

  const scrAngle = screen.orientation?.angle;
  if (typeof scrAngle === 'number' && Number.isFinite(scrAngle)) {
    const norm = (((Math.round(scrAngle / 90) * 90) % 360) + 360) % 360;
    if (norm === 90 || norm === 180 || norm === 270) return norm;
    return 0;
  }

  return window.innerWidth > window.innerHeight ? 90 : 0;
}

function readTrackCapabilities(track?: MediaStreamTrack | null): CameraCapabilities {
  const rawCaps = (track && typeof track.getCapabilities === 'function'
    ? track.getCapabilities()
    : {}) as Record<string, unknown>;
  const zoomCap = rawCaps.zoom as { min?: number; max?: number; step?: number } | undefined;

  return {
    zoom:
      zoomCap && typeof zoomCap.min === 'number' && typeof zoomCap.max === 'number'
        ? {
            min: zoomCap.min,
            max: zoomCap.max,
            step: typeof zoomCap.step === 'number' ? zoomCap.step : 0.1,
          }
        : undefined,
    torch: Boolean(rawCaps.torch),
    wakeLockSupported: 'wakeLock' in navigator,
  };
}

export function CameraPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, ManagedPeer>>(new Map());
  const pendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const tcpSenderRef = useRef<TcpStreamSender | null>(null);
  const tcpViewerCountRef = useRef(0);
  const configRef = useRef<CameraConfig>({ ...DEFAULT_CAMERA_CONFIG });
  const oledBlackoutRef = useRef(false);
  const streamingRef = useRef(false);
  const autoEcoTimerRef = useRef<number | null>(null);
  const bitrateDebounceRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const lastLatencyReportRef = useRef(0);
  const tcpLatencyRef = useRef<number | null>(null);
  const autoRotationRef = useRef<0 | 90 | 180 | 270>(0);
  const physicalAngleRef = useRef<0 | 90 | 180 | 270>(0);
  const hasGravitySampleRef = useRef(false);

  // Serialization guards to prevent iOS AVCaptureSession stalls when controls change rapidly
  const cachedCapabilitiesRef = useRef<CameraCapabilities>({
    torch: false,
    wakeLockSupported: 'wakeLock' in navigator,
  });
  const applyingControlsRef = useRef(false);
  const queuedControlsRef = useRef<CameraConfig | null>(null);
  const capturingRef = useRef(false);
  const queuedCaptureRef = useRef<CameraConfig | null>(null);
  const motionPermRequestedRef = useRef(false);

  const rawTrackSizeRef = useRef<{ width: number; height: number; fps: number }>({
    width: 0,
    height: 0,
    fps: 0,
  });

  const [wsConnected, setWsConnected] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [config, setConfig] = useState<CameraConfig>({ ...DEFAULT_CAMERA_CONFIG });
  const [actualInfo, setActualInfo] = useState({ width: 0, height: 0, fps: 0 });
  const [isHorizontal, setIsHorizontal] = useState(false);
  const [oledBlackout, setOledBlackout] = useState(false);
  const [activeEncoderCount, setActiveEncoderCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const isSecure = window.isSecureContext;
  const httpsRedirectUrl = `https://${window.location.hostname}:3443/cam`;

  const clearAutoEcoTimer = useCallback(() => {
    if (autoEcoTimerRef.current !== null) {
      window.clearTimeout(autoEcoTimerRef.current);
      autoEcoTimerRef.current = null;
    }
  }, []);

  // Keep <video> linked safely so iOS WebKit never throttles the media process QoS,
  // while pausing playback in OLED Blackout (when WebRTC/Worker is active) to save GPU rendering.
  const syncPowerAndPreviewState = useCallback(() => {
    const stream = streamRef.current;
    const video = videoRef.current;
    const isBlackout = oledBlackoutRef.current;
    const rtcPeers = peersRef.current.size;
    const tcpViewers = tcpViewerCountRef.current;
    setActiveEncoderCount(rtcPeers + (tcpViewers > 0 ? 1 : 0));

    if (!video || !stream) return;
    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }

    const tcpNeedsDomVideo = Boolean(tcpSenderRef.current?.needsDomVideoElement());
    const shouldPlayPreview = !isBlackout || tcpNeedsDomVideo;

    if (shouldPlayPreview) {
      if (video.paused) {
        void video.play().catch(() => undefined);
      }
    } else if (!video.paused) {
      video.pause();
    }
  }, []);

  const reportStatus = useCallback(
    (
      override?: Partial<{
        streaming: boolean;
        error: string | null;
        wakeLockActive: boolean;
        oledBlackout: boolean;
        tcpLatencyMs: number | null;
      }>,
    ) => {
      const track = streamRef.current?.getVideoTracks()[0];
      const settings = track?.getSettings?.() ?? {};

      const vidW = videoRef.current?.videoWidth || 0;
      const vidH = videoRef.current?.videoHeight || 0;
      const rawW = Number(vidW || settings.width || rawTrackSizeRef.current.width || 0);
      const rawH = Number(vidH || settings.height || rawTrackSizeRef.current.height || 0);
      const fps = Math.round(Number(settings.frameRate || rawTrackSizeRef.current.fps || 0));
      if (rawW > 0 && rawH > 0) {
        rawTrackSizeRef.current = { width: rawW, height: rawH, fps };
      }

      const facing = configRef.current.facingMode;
      const uiAngle = readUiOrientationAngle();
      let streamBaseAngle: 0 | 90 | 180 | 270 = uiAngle;
      if (rawW > 0 && rawH > 0) {
        if (rawW < rawH) {
          streamBaseAngle = uiAngle === 180 ? 180 : 0;
        } else if (uiAngle === 90 || uiAngle === 270) {
          streamBaseAngle = uiAngle;
        } else if (
          hasGravitySampleRef.current &&
          (physicalAngleRef.current === 90 || physicalAngleRef.current === 270)
        ) {
          streamBaseAngle = physicalAngleRef.current;
        } else {
          streamBaseAngle = 90;
        }
      }

      const physicalAngle = hasGravitySampleRef.current
        ? physicalAngleRef.current
        : streamBaseAngle;
      const tiltCcw = (((physicalAngle - streamBaseAngle) % 360) + 360) % 360;
      const effectiveAutoRot: 0 | 90 | 180 | 270 =
        facing === 'user'
          ? (tiltCcw as 0 | 90 | 180 | 270)
          : (((360 - tiltCcw) % 360) as 0 | 90 | 180 | 270);

      autoRotationRef.current = effectiveAutoRot;
      const fallbackSensorRot: 0 | 90 | 180 | 270 =
        rawW > 0 && rawW < rawH
          ? facing === 'user'
            ? 270
            : 90
          : streamBaseAngle === 270
            ? 180
            : 0;
      tcpSenderRef.current?.setAutoRotation(effectiveAutoRot, fallbackSensorRot);

      const swap = effectiveAutoRot === 90 || effectiveAutoRot === 270;
      const width = swap ? rawH : rawW;
      const height = swap ? rawW : rawH;

      setActualInfo({ width, height, fps });
      setIsHorizontal(width > height);

      const activeEncoders =
        peersRef.current.size + (tcpViewerCountRef.current > 0 ? 1 : 0);

      signalingRef.current?.send({
        type: 'camera-status',
        status: {
          connected: true,
          streaming: override?.streaming ?? Boolean(track && track.readyState === 'live'),
          actualWidth: width,
          actualHeight: height,
          actualFps: fps,
          facingMode: configRef.current.facingMode,
          wakeLockActive:
            override?.wakeLockActive ?? Boolean(wakeLockRef.current && !wakeLockRef.current.released),
          oledBlackout: override?.oledBlackout ?? oledBlackoutRef.current,
          autoRotation: effectiveAutoRot,
          activeEncoders,
          tcpLatencyMs: override?.tcpLatencyMs ?? tcpLatencyRef.current,
          capabilities: cachedCapabilitiesRef.current,
          deviceLabel: track?.label || 'iPhone Camera',
          error: override?.error ?? null,
        },
      });
    },
    [],
  );

  const applyOledState = useCallback(
    (nextBlackout: boolean, broadcastPatch: boolean, rewakeDelayMs = AUTO_ECO_REWAKE_MS) => {
      clearAutoEcoTimer();
      oledBlackoutRef.current = nextBlackout;
      setOledBlackout(nextBlackout);
      configRef.current = { ...configRef.current, oledBlackout: nextBlackout };
      syncPowerAndPreviewState();

      if (broadcastPatch) {
        signalingRef.current?.send({
          type: 'update-camera-config',
          patch: { oledBlackout: nextBlackout },
        });
      }
      reportStatus({ oledBlackout: nextBlackout });

      if (!nextBlackout && streamingRef.current && configRef.current.autoEcoMode) {
        autoEcoTimerRef.current = window.setTimeout(() => {
          if (streamingRef.current && configRef.current.autoEcoMode && !oledBlackoutRef.current) {
            applyOledState(true, true);
          }
        }, rewakeDelayMs);
      }
    },
    [clearAutoEcoTimer, reportStatus, syncPowerAndPreviewState],
  );

  const requestWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> };
      };
      if (!nav.wakeLock) return;
      if (wakeLockRef.current && !wakeLockRef.current.released) return;
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
      reportStatus({ wakeLockActive: true });
    } catch {
      // Ignore wakeLock denial
    }
  }, [reportStatus]);

  // Coalesced hardware zoom/torch updater: at most ONE applyConstraints runs at a time,
  // preventing iOS AVCaptureDevice lock contention and FPS drops while dragging sliders.
  const enqueueTrackControls = useCallback((cfg: CameraConfig) => {
    queuedControlsRef.current = cfg;
    if (applyingControlsRef.current) return;

    const drain = async () => {
      applyingControlsRef.current = true;
      try {
        while (queuedControlsRef.current) {
          const target = queuedControlsRef.current;
          queuedControlsRef.current = null;
          const track = streamRef.current?.getVideoTracks()[0];
          if (!track || track.readyState !== 'live') break;

          const caps = cachedCapabilitiesRef.current;
          const advanced: Array<Record<string, unknown>> = [];

          if (caps.zoom) {
            const clampedZoom = Math.min(
              caps.zoom.max,
              Math.max(caps.zoom.min, target.zoom),
            );
            advanced.push({ zoom: clampedZoom });
          }

          if (caps.torch) {
            advanced.push({ torch: target.torch });
          }

          if (advanced.length > 0) {
            try {
              await track.applyConstraints({
                advanced: advanced as MediaTrackConstraintSet[],
              });
            } catch {
              // Ignore unsupported advanced constraints
            }
          }
        }
      } finally {
        applyingControlsRef.current = false;
      }
    };

    void drain();
  }, []);

  const syncAllPeerBitrates = useCallback(async () => {
    const cfg = configRef.current;
    const spec = QUALITY_PRESETS[cfg.preset];
    const hasObs = Array.from(peersRef.current.values()).some((entry) => entry.role === 'obs');

    for (const entry of peersRef.current.values()) {
      const isSecondaryControl = hasObs && entry.role === 'control' && !entry.fullQuality;
      await applyVideoBitrate(entry.pc, {
        maxBitrateKbps: cfg.maxBitrateKbps,
        maxFramerate: spec.fps,
        lowPowerPreview: isSecondaryControl,
      });
    }
  }, []);

  const scheduleBitrateSync = useCallback(() => {
    if (bitrateDebounceRef.current !== null) {
      window.clearTimeout(bitrateDebounceRef.current);
    }
    bitrateDebounceRef.current = window.setTimeout(() => {
      bitrateDebounceRef.current = null;
      void syncAllPeerBitrates();
    }, 150);
  }, [syncAllPeerBitrates]);

  const closePeer = useCallback(
    (viewerId: string) => {
      const existing = peersRef.current.get(viewerId);
      if (!existing) {
        pendingIceRef.current.delete(viewerId);
        return;
      }
      if (existing.disconnectTimer !== null) {
        window.clearTimeout(existing.disconnectTimer);
      }
      existing.pc.onicecandidate = null;
      existing.pc.onconnectionstatechange = null;
      existing.pc.oniceconnectionstatechange = null;
      existing.pc.close();
      peersRef.current.delete(viewerId);
      pendingIceRef.current.delete(viewerId);

      syncPowerAndPreviewState();
      void syncAllPeerBitrates();
      reportStatus();
    },
    [reportStatus, syncAllPeerBitrates, syncPowerAndPreviewState],
  );

  const createOfferForViewer = useCallback(
    async (viewerId: string, viewerRole: ClientRole = 'obs', fullQuality = false) => {
      const stream = streamRef.current;
      const signaling = signalingRef.current;
      if (!stream || !signaling) return;
      if (configRef.current.transportMode === 'tcp') return;

      closePeer(viewerId);
      const pc = createLocalPeerConnection();
      const managed: ManagedPeer = {
        pc,
        role: viewerRole,
        fullQuality,
        disconnectTimer: null,
      };
      peersRef.current.set(viewerId, managed);
      syncPowerAndPreviewState();

      for (const videoTrack of stream.getVideoTracks()) {
        pc.addTrack(videoTrack, stream);
      }

      preferH264Codec(pc);

      const cfg = configRef.current;
      const spec = QUALITY_PRESETS[cfg.preset];
      const hasObs = Array.from(peersRef.current.values()).some((entry) => entry.role === 'obs');
      const isSecondaryControl = hasObs && viewerRole === 'control' && !fullQuality;

      await applyVideoBitrate(pc, {
        maxBitrateKbps: cfg.maxBitrateKbps,
        maxFramerate: spec.fps,
        lowPowerPreview: isSecondaryControl,
      });

      let offerSent = false;
      const localIceBuffer: RTCIceCandidateInit[] = [];

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          const cand = event.candidate.toJSON();
          if (offerSent) {
            signaling.send({
              type: 'rtc-ice',
              targetId: viewerId,
              candidate: cand,
            });
          } else {
            localIceBuffer.push(cand);
          }
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          if (managed.disconnectTimer !== null) {
            window.clearTimeout(managed.disconnectTimer);
            managed.disconnectTimer = null;
          }
          void syncAllPeerBitrates();
          reportStatus();
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          closePeer(viewerId);
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') {
          closePeer(viewerId);
        } else if (pc.iceConnectionState === 'disconnected') {
          if (managed.disconnectTimer !== null) {
            window.clearTimeout(managed.disconnectTimer);
          }
          managed.disconnectTimer = window.setTimeout(() => {
            if (
              pc.iceConnectionState === 'disconnected' ||
              pc.iceConnectionState === 'failed'
            ) {
              closePeer(viewerId);
            }
          }, 4500);
        } else if (
          pc.iceConnectionState === 'connected' ||
          pc.iceConnectionState === 'completed'
        ) {
          if (managed.disconnectTimer !== null) {
            window.clearTimeout(managed.disconnectTimer);
            managed.disconnectTimer = null;
          }
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      signaling.send({
        type: 'rtc-offer',
        targetId: viewerId,
        sdp: pc.localDescription ?? offer,
      });
      offerSent = true;
      for (const cand of localIceBuffer) {
        signaling.send({
          type: 'rtc-ice',
          targetId: viewerId,
          candidate: cand,
        });
      }
      reportStatus();
    },
    [closePeer, reportStatus, syncAllPeerBitrates, syncPowerAndPreviewState],
  );

  const startCapture = useCallback(
    async (initialTargetConfig: CameraConfig) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Este navegador bloqueó el acceso a la cámara. Abre esta página usando HTTPS.');
        return;
      }

      if (capturingRef.current) {
        queuedCaptureRef.current = initialTargetConfig;
        return;
      }

      capturingRef.current = true;
      setStarting(true);
      setError(null);

      // Request iOS motion permission inside user tap so physical phone orientation works even with Portrait Lock ON
      if (!motionPermRequestedRef.current || !hasGravitySampleRef.current) {
        motionPermRequestedRef.current = true;
        try {
          const dme = DeviceMotionEvent as unknown as {
            requestPermission?: () => Promise<'granted' | 'denied'>;
          };
          if (typeof dme?.requestPermission === 'function') {
            await dme.requestPermission().catch(() => undefined);
          }
        } catch {
          // Ignore if motion permission is unavailable
        }
      }

      let targetConfig: CameraConfig | null = initialTargetConfig;

      try {
        while (targetConfig) {
          const cfg = targetConfig;
          queuedCaptureRef.current = null;
          const spec = QUALITY_PRESETS[cfg.preset];
          const wasInitialStart = !streamingRef.current;

          // Release previous hardware capture track FIRST so iOS AVCaptureDevice cleanly switches formats without contention
          if (streamRef.current) {
            for (const oldTrack of streamRef.current.getTracks()) {
              oldTrack.stop();
            }
            streamRef.current = null;
          }

          // Native iOS-friendly ideal constraints: lets AVCaptureSession pick its fastest hardware 16:9 video format
          const newStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              facingMode: { ideal: cfg.facingMode },
              width: { ideal: spec.width },
              height: { ideal: spec.height },
              frameRate: { ideal: spec.fps },
            },
          });

          const newTrack = newStream.getVideoTracks()[0];
          if (!newTrack) {
            throw new Error('No se encontró pista de video.');
          }

          cachedCapabilitiesRef.current = readTrackCapabilities(newTrack);
          const settings = newTrack.getSettings?.() ?? {};
          rawTrackSizeRef.current = {
            width: Number(settings.width || spec.width),
            height: Number(settings.height || spec.height),
            fps: Math.round(Number(settings.frameRate || spec.fps)),
          };

          streamRef.current = newStream;
          streamingRef.current = true;

          // Swap track seamlessly in-place on all active WebRTC peers WITHOUT tearing down connections!
          for (const entry of peersRef.current.values()) {
            const sender = entry.pc.getSenders().find((s) => s.track?.kind === 'video');
            if (sender) {
              await sender.replaceTrack(newTrack);
            }
          }
          await syncAllPeerBitrates();

          if (videoRef.current) {
            videoRef.current.srcObject = newStream;
            await videoRef.current.play().catch(() => undefined);

            if (!tcpSenderRef.current) {
              tcpSenderRef.current = new TcpStreamSender(cfg, {
                onViewerCountChange: (count) => {
                  tcpViewerCountRef.current = count;
                  syncPowerAndPreviewState();
                  reportStatus();
                },
                onLatencyUpdate: (latencyMs) => {
                  tcpLatencyRef.current = latencyMs;
                  const now = Date.now();
                  if (now - lastLatencyReportRef.current > 2000) {
                    lastLatencyReportRef.current = now;
                    reportStatus({ tcpLatencyMs: latencyMs });
                  }
                },
              });
            } else {
              tcpSenderRef.current.updateConfig(cfg);
            }
            tcpSenderRef.current.setAutoRotation(autoRotationRef.current);
            tcpSenderRef.current.start(videoRef.current, newTrack);
          }

          syncPowerAndPreviewState();
          if (cfg.zoom !== 1 || cfg.torch) {
            enqueueTrackControls(cfg);
          }
          await requestWakeLock();

          setStreaming(true);
          setStarting(false);
          reportStatus({ streaming: true, error: null });

          clearAutoEcoTimer();
          if (cfg.autoEcoMode && !oledBlackoutRef.current) {
            autoEcoTimerRef.current = window.setTimeout(() => {
              if (streamingRef.current && configRef.current.autoEcoMode && !oledBlackoutRef.current) {
                applyOledState(true, true);
              }
            }, AUTO_ECO_INITIAL_MS);
          }

          // Only ask viewers to join on initial start or if no transport is currently connected
          if (
            wasInitialStart ||
            (peersRef.current.size === 0 && tcpViewerCountRef.current === 0)
          ) {
            signalingRef.current?.send({ type: 'request-reconnect' });
          }

          targetConfig = queuedCaptureRef.current;
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'No se pudo iniciar la cámara del iPhone.';
        streamingRef.current = false;
        setError(msg);
        setStarting(false);
        setStreaming(false);
        reportStatus({ streaming: false, error: msg });
      } finally {
        capturingRef.current = false;
      }
    },
    [
      applyOledState,
      clearAutoEcoTimer,
      enqueueTrackControls,
      reportStatus,
      requestWakeLock,
      syncAllPeerBitrates,
      syncPowerAndPreviewState,
    ],
  );

  const handleRemoteConfigUpdate = useCallback(
    async (nextConfig: CameraConfig) => {
      const prev = configRef.current;
      configRef.current = nextConfig;
      setConfig(nextConfig);

      const oledChanged = prev.oledBlackout !== nextConfig.oledBlackout;
      if (oledChanged) {
        oledBlackoutRef.current = nextConfig.oledBlackout;
        setOledBlackout(nextConfig.oledBlackout);
        clearAutoEcoTimer();
        if (!nextConfig.oledBlackout && streamingRef.current && nextConfig.autoEcoMode) {
          autoEcoTimerRef.current = window.setTimeout(() => {
            if (streamingRef.current && configRef.current.autoEcoMode && !oledBlackoutRef.current) {
              applyOledState(true, true);
            }
          }, AUTO_ECO_REWAKE_MS);
        }
        syncPowerAndPreviewState();
      } else if (
        !prev.autoEcoMode &&
        nextConfig.autoEcoMode &&
        streamingRef.current &&
        !oledBlackoutRef.current
      ) {
        clearAutoEcoTimer();
        autoEcoTimerRef.current = window.setTimeout(() => {
          if (streamingRef.current && configRef.current.autoEcoMode && !oledBlackoutRef.current) {
            applyOledState(true, true);
          }
        }, AUTO_ECO_INITIAL_MS);
      } else if (prev.autoEcoMode && !nextConfig.autoEcoMode) {
        clearAutoEcoTimer();
      }

      tcpSenderRef.current?.updateConfig(nextConfig);

      if (prev.transportMode !== nextConfig.transportMode) {
        if (nextConfig.transportMode === 'tcp') {
          for (const entry of peersRef.current.values()) {
            if (entry.disconnectTimer !== null) window.clearTimeout(entry.disconnectTimer);
            entry.pc.close();
          }
          peersRef.current.clear();
          syncPowerAndPreviewState();
        }
      }

      const track = streamRef.current?.getVideoTracks()[0];
      if (!track) {
        if (oledChanged) reportStatus({ oledBlackout: nextConfig.oledBlackout });
        return;
      }

      const needsReacquire =
        prev.facingMode !== nextConfig.facingMode || prev.preset !== nextConfig.preset;

      if (needsReacquire) {
        await startCapture(nextConfig);
        return;
      }

      if (prev.maxBitrateKbps !== nextConfig.maxBitrateKbps) {
        scheduleBitrateSync();
      }

      if (prev.zoom !== nextConfig.zoom || prev.torch !== nextConfig.torch) {
        enqueueTrackControls(nextConfig);
      }

      if (oledChanged) {
        reportStatus({ oledBlackout: nextConfig.oledBlackout });
      }
    },
    [
      applyOledState,
      clearAutoEcoTimer,
      enqueueTrackControls,
      reportStatus,
      scheduleBitrateSync,
      startCapture,
      syncPowerAndPreviewState,
    ],
  );

  useEffect(() => {
    const signaling = new SignalingClient('camera');
    signalingRef.current = signaling;

    const offConn = signaling.onConnection((connected) => {
      setWsConnected(connected);
      if (connected && streamRef.current) {
        reportStatus();
      }
    });

    const offMsg = signaling.onMessage((msg: WsServerMessage) => {
      switch (msg.type) {
        case 'state-sync': {
          configRef.current = msg.state.cameraConfig;
          oledBlackoutRef.current = msg.state.cameraConfig.oledBlackout;
          setConfig(msg.state.cameraConfig);
          setOledBlackout(msg.state.cameraConfig.oledBlackout);
          if (streamRef.current) {
            void handleRemoteConfigUpdate(msg.state.cameraConfig);
          }
          break;
        }
        case 'camera-config': {
          void handleRemoteConfigUpdate(msg.config);
          break;
        }
        case 'viewer-join': {
          if (streamRef.current) {
            void createOfferForViewer(
              msg.viewerId,
              msg.viewerRole ?? 'obs',
              Boolean(msg.fullQuality),
            );
          }
          break;
        }
        case 'viewer-quality': {
          const entry = peersRef.current.get(msg.viewerId);
          if (entry && entry.fullQuality !== msg.fullQuality) {
            entry.fullQuality = msg.fullQuality;
            void syncAllPeerBitrates();
          }
          break;
        }
        case 'viewer-leave': {
          closePeer(msg.viewerId);
          break;
        }
        case 'rtc-answer': {
          const entry = peersRef.current.get(msg.fromId);
          if (entry) {
            void entry.pc
              .setRemoteDescription(new RTCSessionDescription(msg.sdp))
              .then(async () => {
                const queued = pendingIceRef.current.get(msg.fromId);
                if (queued && queued.length > 0) {
                  pendingIceRef.current.delete(msg.fromId);
                  for (const cand of queued) {
                    await entry.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => undefined);
                  }
                }
              })
              .catch(() => undefined);
          }
          break;
        }
        case 'rtc-ice': {
          const entry = peersRef.current.get(msg.fromId);
          if (entry && msg.candidate) {
            if (entry.pc.remoteDescription) {
              void entry.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => undefined);
            } else {
              const list = pendingIceRef.current.get(msg.fromId) ?? [];
              list.push(msg.candidate);
              pendingIceRef.current.set(msg.fromId, list);
            }
          }
          break;
        }
      }
    });

    signaling.connect();

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && streamRef.current) {
        void requestWakeLock();
      }
    };

    const gravitySign = isAppleTouchDevice() ? -1 : 1;
    let lastMotionEvalMs = 0;
    let pendingCandidateAngle: 0 | 90 | 180 | 270 | null = null;
    let pendingCandidateHits = 0;

    const onDeviceMotion = (event: DeviceMotionEvent) => {
      const now = performance.now();
      if (hasGravitySampleRef.current && now - lastMotionEvalMs < 180) return;
      const acc = event.accelerationIncludingGravity;
      if (!acc || typeof acc.x !== 'number' || typeof acc.y !== 'number') return;
      lastMotionEvalMs = now;

      // Normalize to skyward UP vector in device-fixed portrait frame (+X right edge, +Y top edge)
      const upX = gravitySign * acc.x;
      const upY = gravitySign * acc.y;
      const planarMag = Math.hypot(upX, upY);
      if (planarMag < 3.2) {
        // Phone is lying nearly flat on a desk; preserve current orientation without jitter
        return;
      }

      const absX = Math.abs(upX);
      const absY = Math.abs(upY);
      const major = Math.max(absX, absY);
      const minor = Math.min(absX, absY);
      if (hasGravitySampleRef.current && major < minor * 1.3) {
        // Hysteresis deadzone near 45° diagonals
        return;
      }

      let candidate: 0 | 90 | 180 | 270;
      if (absX > absY) {
        // upX > 0: right edge points UP -> top of phone points LEFT (90° CCW)
        // upX < 0: left edge points UP  -> top of phone points RIGHT (270° CCW)
        candidate = upX > 0 ? 90 : 270;
      } else {
        // upY >= 0: top edge points UP (vertical upright, 0°)
        // upY < 0:  bottom edge points UP (vertical upside-down, 180°)
        candidate = upY >= 0 ? 0 : 180;
      }

      if (!hasGravitySampleRef.current) {
        hasGravitySampleRef.current = true;
        physicalAngleRef.current = candidate;
        pendingCandidateAngle = null;
        pendingCandidateHits = 0;
        if (streamingRef.current) {
          reportStatus();
        }
        return;
      }

      if (candidate === physicalAngleRef.current) {
        pendingCandidateAngle = null;
        pendingCandidateHits = 0;
        return;
      }

      if (pendingCandidateAngle === candidate) {
        pendingCandidateHits++;
      } else {
        pendingCandidateAngle = candidate;
        pendingCandidateHits = 1;
      }

      if (pendingCandidateHits >= 2) {
        physicalAngleRef.current = candidate;
        pendingCandidateAngle = null;
        pendingCandidateHits = 0;
        if (streamingRef.current) {
          reportStatus();
        }
      }
    };

    let orientTimer: number | null = null;
    const onOrientationChange = () => {
      if (!streamRef.current) return;
      reportStatus();
      if (orientTimer !== null) window.clearTimeout(orientTimer);
      orientTimer = window.setTimeout(() => {
        if (!streamRef.current) return;
        const viewportLandscape = window.innerWidth > window.innerHeight;
        const curW = videoRef.current?.videoWidth || rawTrackSizeRef.current.width;
        const curH = videoRef.current?.videoHeight || rawTrackSizeRef.current.height;
        if (curW > 0 && curH > 0 && viewportLandscape !== curW > curH) {
          void startCapture(configRef.current);
        } else {
          reportStatus();
        }
      }, 320);
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('devicemotion', onDeviceMotion, { passive: true });
    window.addEventListener('orientationchange', onOrientationChange);
    screen.orientation?.addEventListener?.('change', onOrientationChange);

    return () => {
      clearAutoEcoTimer();
      if (bitrateDebounceRef.current !== null) {
        window.clearTimeout(bitrateDebounceRef.current);
      }
      window.removeEventListener('devicemotion', onDeviceMotion);
      if (orientTimer !== null) window.clearTimeout(orientTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('orientationchange', onOrientationChange);
      screen.orientation?.removeEventListener?.('change', onOrientationChange);
      offConn();
      offMsg();
      signaling.disconnect();
      tcpSenderRef.current?.stop();
      tcpSenderRef.current = null;
      for (const entry of peersRef.current.values()) {
        if (entry.disconnectTimer !== null) window.clearTimeout(entry.disconnectTimer);
        entry.pc.close();
      }
      peersRef.current.clear();
      if (streamRef.current) {
        for (const t of streamRef.current.getTracks()) t.stop();
        streamRef.current = null;
      }
      streamingRef.current = false;
      void wakeLockRef.current?.release().catch(() => undefined);
    };
  }, [
    clearAutoEcoTimer,
    closePeer,
    createOfferForViewer,
    handleRemoteConfigUpdate,
    reportStatus,
    requestWakeLock,
    startCapture,
  ]);

  const toggleFacingMode = () => {
    const nextFacing = configRef.current.facingMode === 'environment' ? 'user' : 'environment';
    const nextCfg = { ...configRef.current, facingMode: nextFacing as CameraConfig['facingMode'] };
    configRef.current = nextCfg;
    setConfig(nextCfg);
    signalingRef.current?.send({
      type: 'update-camera-config',
      patch: { facingMode: nextFacing },
    });
    if (streamRef.current) {
      void startCapture(nextCfg);
    }
  };

  const toggleOledBlackout = () => {
    applyOledState(!oledBlackoutRef.current, true);
  };

  const toggleAutoEco = () => {
    const nextEco = !configRef.current.autoEcoMode;
    configRef.current = { ...configRef.current, autoEcoMode: nextEco };
    setConfig((prev) => ({ ...prev, autoEcoMode: nextEco }));
    signalingRef.current?.send({
      type: 'update-camera-config',
      patch: { autoEcoMode: nextEco },
    });
    if (nextEco && streamingRef.current && !oledBlackoutRef.current) {
      clearAutoEcoTimer();
      autoEcoTimerRef.current = window.setTimeout(() => {
        if (streamingRef.current && configRef.current.autoEcoMode && !oledBlackoutRef.current) {
          applyOledState(true, true);
        }
      }, AUTO_ECO_INITIAL_MS);
    } else if (!nextEco) {
      clearAutoEcoTimer();
    }
  };

  if (!isSecure) {
    return (
      <div className="cam-page">
        <div className="cam-center-overlay">
          <ShieldAlert size={36} color="#f59e0b" />
          <h2>Se requiere HTTPS</h2>
          <p>Abre el enlace seguro para usar la cámara en Safari.</p>
          <a className="cam-btn primary" href={httpsRedirectUrl} style={{ textDecoration: 'none' }}>
            Abrir HTTPS
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="cam-page">
      <video
        ref={videoRef}
        className="cam-preview"
        autoPlay
        playsInline
        muted
        onResize={() => reportStatus()}
        style={
          oledBlackout
            ? {
                width: 2,
                height: 2,
                opacity: 0,
                pointerEvents: 'none',
              }
            : {
                transform: config.facingMode === 'user' ? 'scaleX(-1)' : undefined,
              }
        }
      />

      {!oledBlackout && (
        <div className="cam-hud-top">
          <div className="cam-pill">
            <span className={`dot ${wsConnected ? (streaming ? 'live' : 'warn') : 'err'}`} />
            {wsConnected ? (streaming ? 'EN VIVO' : 'LISTO') : 'RECONECTANDO'}
          </div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {streaming && (
              <div className="cam-pill" title="Streams codificados por hardware">
                <Leaf size={12} color="#22c55e" />
                {activeEncoderCount <= 1 ? 'Eco HW' : `${activeEncoderCount}× HW`}
              </div>
            )}
            {actualInfo.width > 0 && (
              <div className="cam-pill">
                {isHorizontal ? '16:9 · ' : ''}
                {actualInfo.width}×{actualInfo.height}
                {actualInfo.fps > 0 ? ` · ${actualInfo.fps}fps` : ''}
              </div>
            )}
          </div>
        </div>
      )}

      {!streaming && (
        <div className="cam-center-overlay">
          <Camera size={38} color="#38bdf8" />
          <h2>Cámara lista</h2>
          <p>
            Optimizado para Wi-Fi fluido y alta nitidez H.264 por hardware con bajo consumo.
          </p>
          {error && <p style={{ color: '#fca5a5', fontSize: 13 }}>{error}</p>}
          <button
            className="cam-btn primary"
            disabled={starting}
            onClick={() => void startCapture(configRef.current)}
          >
            <Camera size={18} />
            {starting ? 'Iniciando...' : 'Iniciar cámara'}
          </button>
        </div>
      )}

      {streaming && !oledBlackout && (
        <div className="cam-hud-bottom">
          <button className="cam-btn" onClick={toggleFacingMode}>
            <SwitchCamera size={18} />
            Lente
          </button>

          <button
            className={`cam-btn ${config.autoEcoMode ? 'eco-active' : ''}`}
            onClick={toggleAutoEco}
          >
            <BatteryCharging size={18} />
            {config.autoEcoMode ? 'Auto-Eco ON' : 'Auto-Eco OFF'}
          </button>

          <button className="cam-btn" onClick={toggleOledBlackout}>
            <Moon size={18} />
            Pantalla OLED
          </button>
        </div>
      )}

      {oledBlackout && (
        <div className="oled-blackout" onClick={toggleOledBlackout}>
          <span className="oled-hint">
            Modo Ahorro OLED Activo · Toca para encender pantalla
          </span>
        </div>
      )}
    </div>
  );
}
