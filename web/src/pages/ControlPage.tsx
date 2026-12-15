import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  BatteryCharging,
  Camera,
  Check,
  Copy,
  Eye,
  EyeOff,
  Flashlight,
  FlipHorizontal2,
  Leaf,
  Maximize2,
  Minimize2,
  Monitor,
  Moon,
  Power,
  QrCode,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Sliders,
  Smartphone,
  Sparkles,
  Usb,
  Video,
  VideoOff,
  Wifi,
} from 'lucide-react';
import {
  DEFAULT_CAMERA_CONFIG,
  DEFAULT_CAMERA_STATUS,
  DEFAULT_VISUAL_CONFIG,
  QUALITY_PRESETS,
  type CameraConfig,
  type CameraStatus,
  type NetworkApiResponse,
  type QualityPreset,
  type StreamStats,
  type TransportMode,
  type VirtualCamPreset,
  type VirtualCamStatus,
  type VisualConfig,
  type WsServerMessage,
} from '@shared/protocol';
import { VirtualCamFeeder } from '../vcam/virtualCamFeeder';
import { SignalingClient } from '../webrtc/signalingClient';
import {
  acceptIncomingVideoOffer,
  buildVideoStyle,
  collectInboundVideoStats,
  type StatsTracker,
} from '../webrtc/rtcHelpers';
import { TcpStreamReceiver } from '../webrtc/tcpStream';

const AUTO_FALLBACK_TIMEOUT_MS = 3500;
const VCAM_AUTO_STORAGE_KEY = 'proyectoCam.vcamAutoStart';
const VCAM_PRESET_STORAGE_KEY = 'proyectoCam.vcamPreset';

type UiStage = 'welcome' | 'qr' | 'panel';

export function ControlPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const tcpReceiverRef = useRef<TcpStreamReceiver | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const modeRef = useRef<TransportMode>('auto');
  const streamingRef = useRef(false);
  const obsCountRef = useRef(0);
  const statsTrackerRef = useRef<StatsTracker>({ lastBytes: 0, lastTimestamp: 0 });

  const zoomThrottleTimerRef = useRef<number | null>(null);
  const pendingZoomPatchRef = useRef<Partial<CameraConfig> | null>(null);
  const bitrateDebounceTimerRef = useRef<number | null>(null);
  const visualThrottleTimerRef = useRef<number | null>(null);
  const pendingVisualPatchRef = useRef<Partial<VisualConfig> | null>(null);

  const userWantsPreviewRef = useRef(true);
  const forceSimultaneousRef = useRef(false);
  const tabVisibleRef = useRef(document.visibilityState === 'visible');
  const previewStreamingActiveRef = useRef(false);
  const vcamActiveRef = useRef(false);
  const vcamFeederRef = useRef<VirtualCamFeeder | null>(null);
  const vcamAutoTriggeredRef = useRef(false);
  const activeRtcTrackRef = useRef<MediaStreamTrack | null>(null);
  const offerGenRef = useRef(0);

  const [uiStage, setUiStage] = useState<UiStage>('welcome');
  const [showQrDrawer, setShowQrDrawer] = useState(false);
  const [appClosed, setAppClosed] = useState(false);

  const [vcamStatus, setVcamStatus] = useState<VirtualCamStatus>({
    supported: true,
    driverInstalled: true,
    deviceName: 'OBS Virtual Camera',
    active: false,
    starting: false,
    width: 1920,
    height: 1080,
    fps: 30,
    receivingLiveFrames: false,
    framesWritten: 0,
    error: null,
  });
  const [vcamBusy, setVcamBusy] = useState(false);
  const [vcamAutoStart, setVcamAutoStart] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(VCAM_AUTO_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [vcamPreset, setVcamPreset] = useState<VirtualCamPreset>(() => {
    try {
      return window.localStorage.getItem(VCAM_PRESET_STORAGE_KEY) === '720p' ? '720p' : '1080p';
    } catch {
      return '1080p';
    }
  });
  const [streamRevision, setStreamRevision] = useState(0);

  const [previewEnabled, setPreviewEnabled] = useState(true);
  const [autoPausedForObs, setAutoPausedForObs] = useState(false);
  const [previewHasStream, setPreviewHasStream] = useState(false);
  const [tcpHasStream, setTcpHasStream] = useState(false);

  const [cameraConfig, setCameraConfig] = useState<CameraConfig>({ ...DEFAULT_CAMERA_CONFIG });
  const [visualConfig, setVisualConfig] = useState<VisualConfig>({ ...DEFAULT_VISUAL_CONFIG });
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>({ ...DEFAULT_CAMERA_STATUS });
  const [obsCount, setObsCount] = useState(0);
  const [obsStats, setObsStats] = useState<StreamStats | null>(null);
  const [previewStats, setPreviewStats] = useState<StreamStats | null>(null);

  const [network, setNetwork] = useState<NetworkApiResponse | null>(null);
  const [selectedIfaceIdx, setSelectedIfaceIdx] = useState(0);
  const [refreshingNet, setRefreshingNet] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadNetwork = useCallback(async (refreshCerts = false) => {
    setRefreshingNet(true);
    try {
      if (refreshCerts) {
        await fetch('/api/certs/refresh', { method: 'POST' });
      }
      const res = await fetch('/api/network');
      if (res.ok) {
        const data = (await res.json()) as NetworkApiResponse;
        setNetwork(data);
        setSelectedIfaceIdx((prev) => (prev < data.interfaces.length ? prev : 0));
      }
    } finally {
      setRefreshingNet(false);
    }
  }, []);

  useEffect(() => {
    void loadNetwork(false);
  }, [loadNetwork]);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const stopTcpPreview = useCallback(() => {
    tcpReceiverRef.current?.stop();
    tcpReceiverRef.current = null;
    setTcpHasStream(false);
  }, []);

  const closePreviewPeer = useCallback(() => {
    offerGenRef.current++;
    activeRtcTrackRef.current = null;
    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.oniceconnectionstatechange = null;
      pcRef.current.ontrack = null;
      pcRef.current.close();
      pcRef.current = null;
    }
    pendingIceRef.current = [];
    statsTrackerRef.current = { lastBytes: 0, lastTimestamp: 0 };
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setPreviewHasStream(false);
    setPreviewStats(null);
  }, []);

  const startTcpPreview = useCallback(() => {
    if (!previewStreamingActiveRef.current || tcpReceiverRef.current) return;
    closePreviewPeer();
    signalingRef.current?.send({ type: 'viewer-leave' });

    const receiver = new TcpStreamReceiver(
      'control',
      () => canvasRef.current,
      {
        onFirstFrame: () => setTcpHasStream(true),
        onStats: (stats) => setPreviewStats(stats),
        onDisconnect: () => setTcpHasStream(false),
      },
    );
    tcpReceiverRef.current = receiver;
    receiver.start();
  }, [closePreviewPeer]);

  const scheduleAutoFallback = useCallback(() => {
    clearFallbackTimer();
    if (modeRef.current !== 'auto' || !previewStreamingActiveRef.current) return;
    fallbackTimerRef.current = window.setTimeout(() => {
      if (
        modeRef.current === 'auto' &&
        previewStreamingActiveRef.current &&
        !tcpReceiverRef.current
      ) {
        const playing = Boolean(
          (activeRtcTrackRef.current && activeRtcTrackRef.current.readyState === 'live') ||
            (videoRef.current && videoRef.current.videoWidth > 0),
        );
        if (!playing) {
          startTcpPreview();
        }
      }
    }, AUTO_FALLBACK_TIMEOUT_MS);
  }, [clearFallbackTimer, startTcpPreview]);

  const syncPreviewSubscription = useCallback(() => {
    const obsActive = obsCountRef.current > 0;
    const pausedBecauseObs =
      obsActive && userWantsPreviewRef.current && !forceSimultaneousRef.current;
    const shouldBeEnabledInUi = userWantsPreviewRef.current && !pausedBecauseObs;
    const shouldActivelySubscribe =
      (shouldBeEnabledInUi && tabVisibleRef.current) || vcamActiveRef.current;

    setAutoPausedForObs(pausedBecauseObs);
    setPreviewEnabled(shouldBeEnabledInUi);

    if (shouldActivelySubscribe === previewStreamingActiveRef.current) {
      if (shouldActivelySubscribe && modeRef.current !== 'tcp') {
        signalingRef.current?.send({
          type: 'viewer-quality',
          fullQuality: vcamActiveRef.current,
        });
      }
      return;
    }
    previewStreamingActiveRef.current = shouldActivelySubscribe;

    if (shouldActivelySubscribe) {
      if (modeRef.current === 'tcp') {
        if (streamingRef.current) startTcpPreview();
      } else {
        stopTcpPreview();
        signalingRef.current?.send({
          type: 'viewer-join',
          fullQuality: vcamActiveRef.current,
        });
        if (streamingRef.current && modeRef.current === 'auto') {
          scheduleAutoFallback();
        }
      }
    } else {
      clearFallbackTimer();
      signalingRef.current?.send({ type: 'viewer-leave' });
      closePreviewPeer();
      stopTcpPreview();
    }
  }, [
    clearFallbackTimer,
    closePreviewPeer,
    scheduleAutoFallback,
    startTcpPreview,
    stopTcpPreview,
  ]);

  const handleOffer = useCallback(
    async (fromId: string, sdp: RTCSessionDescriptionInit) => {
      const signaling = signalingRef.current;
      if (!signaling || !previewStreamingActiveRef.current || modeRef.current === 'tcp') {
        signaling?.send({ type: 'viewer-leave' });
        return;
      }

      stopTcpPreview();
      closePreviewPeer();
      const myGen = offerGenRef.current;
      const isStale = () => offerGenRef.current !== myGen;

      try {
        await acceptIncomingVideoOffer({
          fromId,
          sdp,
          signaling,
          isStale,
          onPeerCreated: (pc) => {
            pcRef.current = pc;
          },
          getVideoEl: () => videoRef.current,
          pendingIce: pendingIceRef.current,
          onTrack: (track) => {
            activeRtcTrackRef.current = track;
            clearFallbackTimer();
            stopTcpPreview();
            setPreviewHasStream(true);
            setStreamRevision((prev) => prev + 1);
          },
          onIceFailed: () => {
            if (isStale()) return;
            activeRtcTrackRef.current = null;
            setPreviewHasStream(false);
            if (modeRef.current === 'auto' && previewStreamingActiveRef.current) {
              startTcpPreview();
            }
          },
        });

        if (!isStale()) {
          scheduleAutoFallback();
        }
      } catch {
        if (!isStale()) {
          closePreviewPeer();
        }
      }
    },
    [closePreviewPeer, scheduleAutoFallback, startTcpPreview, stopTcpPreview],
  );

  const applyTransportChange = useCallback(
    (nextMode: TransportMode) => {
      modeRef.current = nextMode;
      clearFallbackTimer();
      if (nextMode === 'tcp') {
        closePreviewPeer();
        signalingRef.current?.send({ type: 'viewer-leave' });
        if (streamingRef.current && previewStreamingActiveRef.current) startTcpPreview();
      } else if (nextMode === 'webrtc') {
        stopTcpPreview();
        if (streamingRef.current && previewStreamingActiveRef.current && !pcRef.current) {
          signalingRef.current?.send({
            type: 'viewer-join',
            fullQuality: vcamActiveRef.current,
          });
        }
      } else if (streamingRef.current && previewStreamingActiveRef.current) {
        if (!pcRef.current && !tcpReceiverRef.current) {
          signalingRef.current?.send({
            type: 'viewer-join',
            fullQuality: vcamActiveRef.current,
          });
          scheduleAutoFallback();
        }
      }
    },
    [clearFallbackTimer, closePreviewPeer, scheduleAutoFallback, startTcpPreview, stopTcpPreview],
  );

  useEffect(() => {
    const signaling = new SignalingClient('control');
    signalingRef.current = signaling;

    const offConn = signaling.onConnection((connected) => {
      if (connected) {
        previewStreamingActiveRef.current = false;
        syncPreviewSubscription();
      }
    });

    const offMsg = signaling.onMessage((msg: WsServerMessage) => {
      switch (msg.type) {
        case 'state-sync': {
          setCameraConfig(msg.state.cameraConfig);
          setVisualConfig(msg.state.visualConfig);
          setCameraStatus(msg.state.cameraStatus);
          obsCountRef.current = msg.state.obsCount;
          setObsCount(msg.state.obsCount);
          setObsStats(msg.state.obsStats);
          modeRef.current = msg.state.cameraConfig.transportMode;
          streamingRef.current = msg.state.cameraStatus.streaming;
          if (msg.state.cameraStatus.connected || msg.state.cameraStatus.streaming) {
            setUiStage('panel');
            setShowQrDrawer(false);
          }
          syncPreviewSubscription();
          if (msg.state.cameraStatus.streaming && previewStreamingActiveRef.current) {
            if (modeRef.current === 'tcp') startTcpPreview();
            else if (modeRef.current === 'auto') scheduleAutoFallback();
          }
          break;
        }
        case 'camera-config': {
          const prevMode = modeRef.current;
          setCameraConfig(msg.config);
          if (prevMode !== msg.config.transportMode) {
            applyTransportChange(msg.config.transportMode);
          }
          break;
        }
        case 'visual-config': {
          setVisualConfig(msg.config);
          break;
        }
        case 'camera-status': {
          const wasStreaming = streamingRef.current;
          setCameraStatus(msg.status);
          streamingRef.current = msg.status.streaming;
          if (msg.status.connected || msg.status.streaming) {
            setUiStage('panel');
            setShowQrDrawer(false);
          }
          if (msg.status.streaming && previewStreamingActiveRef.current) {
            if (modeRef.current === 'tcp') {
              startTcpPreview();
            } else if (!wasStreaming && !pcRef.current && !tcpReceiverRef.current) {
              signaling.send({
                type: 'viewer-join',
                fullQuality: vcamActiveRef.current,
              });
              if (modeRef.current === 'auto') scheduleAutoFallback();
            }
          } else if (!msg.status.streaming) {
            clearFallbackTimer();
            stopTcpPreview();
          }
          break;
        }
        case 'obs-stats': {
          const prevObs = obsCountRef.current;
          obsCountRef.current = msg.obsCount;
          setObsCount(msg.obsCount);
          setObsStats(msg.stats);
          if (prevObs === 0 && msg.obsCount > 0) {
            forceSimultaneousRef.current = false;
          }
          if (prevObs !== msg.obsCount) {
            syncPreviewSubscription();
          }
          break;
        }
        case 'camera-disconnected': {
          streamingRef.current = false;
          clearFallbackTimer();
          closePreviewPeer();
          stopTcpPreview();
          break;
        }
        case 'rtc-offer': {
          void handleOffer(msg.fromId, msg.sdp);
          break;
        }
        case 'rtc-ice': {
          if (msg.candidate) {
            const pc = pcRef.current;
            if (pc && pc.remoteDescription) {
              void pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => undefined);
            } else {
              pendingIceRef.current.push(msg.candidate);
            }
          }
          break;
        }
      }
    });

    signaling.connect();

    const onVisibilityChange = () => {
      tabVisibleRef.current = document.visibilityState === 'visible';
      syncPreviewSubscription();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const statsTimer = window.setInterval(async () => {
      if (tcpReceiverRef.current) return;
      const pc = pcRef.current;
      if (!pc) return;
      try {
        const stats = await collectInboundVideoStats(pc, statsTrackerRef.current);
        setPreviewStats(stats);
      } catch {
        // Ignore transient stats errors
      }
    }, 1500);

    return () => {
      if (zoomThrottleTimerRef.current !== null) window.clearTimeout(zoomThrottleTimerRef.current);
      if (bitrateDebounceTimerRef.current !== null) window.clearTimeout(bitrateDebounceTimerRef.current);
      if (visualThrottleTimerRef.current !== null) window.clearTimeout(visualThrottleTimerRef.current);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(statsTimer);
      clearFallbackTimer();
      offConn();
      offMsg();
      signaling.disconnect();
      closePreviewPeer();
      stopTcpPreview();
    };
  }, [
    applyTransportChange,
    clearFallbackTimer,
    closePreviewPeer,
    handleOffer,
    scheduleAutoFallback,
    startTcpPreview,
    stopTcpPreview,
    syncPreviewSubscription,
  ]);

  const togglePreview = () => {
    if (obsCountRef.current > 0) {
      if (autoPausedForObs || !previewEnabled) {
        userWantsPreviewRef.current = true;
        forceSimultaneousRef.current = true;
      } else {
        forceSimultaneousRef.current = false;
      }
    } else {
      userWantsPreviewRef.current = !previewEnabled;
    }
    syncPreviewSubscription();
  };

  const ensureFeederRunning = useCallback(
    (status: VirtualCamStatus) => {
      if (!status.active) return;
      if (!vcamFeederRef.current) {
        vcamFeederRef.current = new VirtualCamFeeder({
          onServerStopped: () => {
            vcamActiveRef.current = false;
            setVcamStatus((prev) => ({
              ...prev,
              active: false,
              receivingLiveFrames: false,
            }));
            syncPreviewSubscription();
          },
          onFormatChange: (width, height, fps) => {
            setVcamStatus((prev) => ({ ...prev, width, height, fps }));
            setVcamPreset(height <= 720 ? '720p' : '1080p');
          },
        });
      }
      vcamFeederRef.current.start({
        width: status.width || 1920,
        height: status.height || 1080,
        fps: status.fps || 30,
      });
    },
    [syncPreviewSubscription],
  );

  const startVirtualCam = useCallback(
    async (presetOverride?: VirtualCamPreset) => {
      const targetPreset = presetOverride ?? vcamPreset;
      const width = targetPreset === '720p' ? 1280 : 1920;
      const height = targetPreset === '720p' ? 720 : 1080;
      const targetFps = QUALITY_PRESETS[cameraConfig.preset]?.fps === 60 ? 60 : 30;

      setVcamBusy(true);
      try {
        const res = await fetch('/api/vcam/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ width, height, fps: targetFps }),
        });
        if (res.ok) {
          const data = (await res.json()) as VirtualCamStatus;
          vcamActiveRef.current = data.active;
          setVcamStatus(data);
          syncPreviewSubscription();
          if (data.active) {
            ensureFeederRunning(data);
            setStreamRevision((prev) => prev + 1);
          } else {
            vcamFeederRef.current?.stop();
          }
        }
      } catch {
        setVcamStatus((prev) => ({
          ...prev,
          error: 'No se pudo conectar con el servicio local de Cámara Virtual.',
        }));
      } finally {
        setVcamBusy(false);
      }
    },
    [cameraConfig.preset, ensureFeederRunning, syncPreviewSubscription, vcamPreset],
  );

  const stopVirtualCam = useCallback(async () => {
    setVcamBusy(true);
    try {
      vcamFeederRef.current?.stop();
      const res = await fetch('/api/vcam/stop', { method: 'POST' });
      if (res.ok) {
        const data = (await res.json()) as VirtualCamStatus;
        vcamActiveRef.current = data.active;
        setVcamStatus(data);
      } else {
        vcamActiveRef.current = false;
        setVcamStatus((prev) => ({ ...prev, active: false }));
      }
    } catch {
      vcamActiveRef.current = false;
      setVcamStatus((prev) => ({ ...prev, active: false }));
    } finally {
      syncPreviewSubscription();
      setVcamBusy(false);
    }
  }, [syncPreviewSubscription]);

  const toggleVirtualCam = useCallback(() => {
    if (vcamBusy) return;
    if (vcamStatus.active) {
      void stopVirtualCam();
    } else {
      void startVirtualCam();
    }
  }, [startVirtualCam, stopVirtualCam, vcamBusy, vcamStatus.active]);

  const toggleVcamAutoStart = () => {
    const next = !vcamAutoStart;
    setVcamAutoStart(next);
    try {
      window.localStorage.setItem(VCAM_AUTO_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignore storage error
    }
    if (next && cameraStatus.streaming && !vcamStatus.active && !vcamBusy) {
      vcamAutoTriggeredRef.current = true;
      void startVirtualCam();
    }
  };

  const changeVcamPreset = (nextPreset: VirtualCamPreset) => {
    setVcamPreset(nextPreset);
    try {
      window.localStorage.setItem(VCAM_PRESET_STORAGE_KEY, nextPreset);
    } catch {
      // Ignore storage error
    }
    if (vcamStatus.active && !vcamBusy) {
      void startVirtualCam(nextPreset);
    }
  };

  useEffect(() => {
    let cancelled = false;
    fetch('/api/vcam/status')
      .then((res) => (res.ok ? (res.json() as Promise<VirtualCamStatus>) : null))
      .then((data) => {
        if (!data || cancelled) return;
        vcamActiveRef.current = data.active;
        setVcamStatus(data);
        if (data.active) {
          syncPreviewSubscription();
          ensureFeederRunning(data);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      vcamFeederRef.current?.stop();
    };
  }, [ensureFeederRunning, syncPreviewSubscription]);

  useEffect(() => {
    if (
      vcamAutoStart &&
      cameraStatus.streaming &&
      vcamStatus.driverInstalled &&
      !vcamStatus.active &&
      !vcamBusy &&
      !vcamAutoTriggeredRef.current
    ) {
      vcamAutoTriggeredRef.current = true;
      void startVirtualCam();
    }
    if (!cameraStatus.connected && !cameraStatus.streaming) {
      vcamAutoTriggeredRef.current = false;
    }
  }, [
    cameraStatus.connected,
    cameraStatus.streaming,
    startVirtualCam,
    vcamAutoStart,
    vcamBusy,
    vcamStatus.active,
    vcamStatus.driverInstalled,
  ]);

  const shutdownApp = async () => {
    vcamFeederRef.current?.stop();
    try {
      await fetch('/api/shutdown', { method: 'POST' });
    } catch {
      // Server may drop socket immediately upon exit
    }
    setAppClosed(true);
    window.close();
  };

  const updateCameraImmediate = (patch: Partial<CameraConfig>) => {
    setCameraConfig((prev) => ({ ...prev, ...patch }));
    if (patch.transportMode !== undefined && patch.transportMode !== modeRef.current) {
      applyTransportChange(patch.transportMode);
    }
    signalingRef.current?.send({ type: 'update-camera-config', patch });
  };

  const updateZoomSmooth = (zoom: number) => {
    setCameraConfig((prev) => ({ ...prev, zoom }));
    pendingZoomPatchRef.current = { zoom };
    if (zoomThrottleTimerRef.current !== null) return;
    zoomThrottleTimerRef.current = window.setTimeout(() => {
      zoomThrottleTimerRef.current = null;
      if (pendingZoomPatchRef.current) {
        const patch = pendingZoomPatchRef.current;
        pendingZoomPatchRef.current = null;
        signalingRef.current?.send({ type: 'update-camera-config', patch });
      }
    }, 80);
  };

  const updateBitrateSmooth = (maxBitrateKbps: number) => {
    setCameraConfig((prev) => ({ ...prev, maxBitrateKbps }));
    if (bitrateDebounceTimerRef.current !== null) {
      window.clearTimeout(bitrateDebounceTimerRef.current);
    }
    bitrateDebounceTimerRef.current = window.setTimeout(() => {
      bitrateDebounceTimerRef.current = null;
      signalingRef.current?.send({
        type: 'update-camera-config',
        patch: { maxBitrateKbps },
      });
    }, 220);
  };

  const updateVisualImmediate = (patch: Partial<VisualConfig>) => {
    setVisualConfig((prev) => ({ ...prev, ...patch }));
    signalingRef.current?.send({ type: 'update-visual-config', patch });
  };

  const updateVisualSmooth = (patch: Partial<VisualConfig>) => {
    setVisualConfig((prev) => ({ ...prev, ...patch }));
    pendingVisualPatchRef.current = { ...(pendingVisualPatchRef.current ?? {}), ...patch };
    if (visualThrottleTimerRef.current !== null) return;
    visualThrottleTimerRef.current = window.setTimeout(() => {
      visualThrottleTimerRef.current = null;
      if (pendingVisualPatchRef.current) {
        const merged = pendingVisualPatchRef.current;
        pendingVisualPatchRef.current = null;
        signalingRef.current?.send({ type: 'update-visual-config', patch: merged });
      }
    }, 40);
  };

  const resetVisual = () => {
    pendingVisualPatchRef.current = null;
    setVisualConfig({ ...DEFAULT_VISUAL_CONFIG });
    signalingRef.current?.send({ type: 'reset-visual-config' });
  };

  const selectPreset = (preset: QualityPreset) => {
    const spec = QUALITY_PRESETS[preset];
    updateCameraImmediate({
      preset,
      maxBitrateKbps: spec.recommendedBitrateKbps,
    });
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Ignore clipboard error
    }
  };

  const activeStats = obsStats || previewStats;
  const latencyMs = activeStats?.rttMs ?? cameraStatus.tcpLatencyMs ?? null;
  const bitrateMbps =
    activeStats && activeStats.bitrateKbps > 0
      ? (activeStats.bitrateKbps / 1000).toFixed(1)
      : null;
  const selectedIface = network?.interfaces[selectedIfaceIdx] ?? null;
  const extraZoom = cameraStatus.capabilities.zoom ? 1 : cameraConfig.zoom;
  const autoRotation = cameraStatus.autoRotation ?? 0;
  const effectiveRotation = visualConfig.rotation !== 0 ? visualConfig.rotation : autoRotation;
  const quarterRotated = effectiveRotation === 90 || effectiveRotation === 270;
  const displayResW =
    activeStats && activeStats.width > 0
      ? quarterRotated
        ? activeStats.height
        : activeStats.width
      : cameraStatus.actualWidth;
  const displayResH =
    activeStats && activeStats.height > 0
      ? quarterRotated
        ? activeStats.width
        : activeStats.height
      : cameraStatus.actualHeight;
  const videoStyle = buildVideoStyle(visualConfig, extraZoom, false, autoRotation, 'box-16-9');
  const canvasStyle = buildVideoStyle(visualConfig, extraZoom, false, autoRotation, 'box-16-9');

  useEffect(() => {
    if (!vcamStatus.active) return;
    vcamFeederRef.current?.updateVisual(visualConfig, autoRotation, extraZoom);
  }, [autoRotation, extraZoom, vcamStatus.active, visualConfig]);

  useEffect(() => {
    if (!vcamStatus.active) return;
    vcamFeederRef.current?.syncSource({
      webrtcActive: previewHasStream,
      webrtcTrack: activeRtcTrackRef.current,
      tcpActive: !previewHasStream && tcpHasStream,
      videoEl: videoRef.current,
      canvasEl: canvasRef.current,
      fps: QUALITY_PRESETS[cameraConfig.preset]?.fps ?? 30,
    });
  }, [
    cameraConfig.preset,
    previewHasStream,
    streamRevision,
    tcpHasStream,
    vcamStatus.active,
  ]);

  if (appClosed) {
    return (
      <div className="dashboard">
        <div className="launch-shell">
          <div className="launch-card">
            <div className="launch-hero-icon">
              <Power size={28} />
            </div>
            <h2>Proyecto-Cam apagado</h2>
            <p className="launch-sub">
              El servidor local se detuvo correctamente. Ya puedes cerrar esta ventana.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Video size={20} />
          </div>
          <div>
            <h1>Proyecto-Cam</h1>
            <p>Cámara inalámbrica HD para PC y OBS</p>
          </div>
        </div>

        <div className="status-strip">
          <span className="badge">
            <span
              className={`dot ${
                cameraStatus.streaming ? 'live' : cameraStatus.connected ? 'warn' : ''
              }`}
            />
            iPhone:{' '}
            {cameraStatus.streaming
              ? cameraStatus.oledBlackout
                ? 'En vivo (OLED Off)'
                : 'En vivo'
              : cameraStatus.connected
                ? 'Conectado'
                : 'Sin conectar'}
          </span>

          <span className={`badge ${obsCount > 0 ? 'info' : ''}`}>
            <Monitor size={13} />
            OBS: {obsCount > 0 ? 'Conectado' : 'Sin abrir'}
          </span>

          <button
            className={`btn btn-sm ${vcamStatus.active ? 'btn-vcam-live' : ''}`}
            onClick={toggleVirtualCam}
            disabled={vcamBusy}
            title={
              vcamStatus.active
                ? `Transmitiendo a "${vcamStatus.deviceName}" (${vcamStatus.width}×${vcamStatus.height}) para Discord, Zoom, Meet y Teams. Clic para detener.`
                : 'Activar Cámara Virtual en 1 clic para Discord, Zoom, Google Meet y Teams (sin abrir OBS)'
            }
          >
            <span className={`dot ${vcamStatus.active ? 'live' : ''}`} />
            {vcamBusy
              ? 'Cámara Virtual...'
              : vcamStatus.active
                ? 'Cámara Virtual: Activa'
                : 'Cámara Virtual'}
          </button>

          {uiStage === 'panel' && (
            <>
              {cameraStatus.streaming && (
                <span className="badge usb" title="Streams codificados en el celular">
                  <Leaf size={13} />
                  {(cameraStatus.activeEncoders ?? 1) <= 1
                    ? '1× HW Eco'
                    : `${cameraStatus.activeEncoders}× HW`}
                </span>
              )}

              <button
                className={`btn btn-sm ${showQrDrawer ? 'active' : ''}`}
                onClick={() => setShowQrDrawer((prev) => !prev)}
              >
                <QrCode size={13} />
                {showQrDrawer ? 'Ocultar QR' : 'QR / OBS'}
              </button>

              {cameraStatus.connected && (
                <button
                  className="btn btn-sm"
                  onClick={() => signalingRef.current?.send({ type: 'request-reconnect' })}
                >
                  <RefreshCw size={13} />
                  Reconectar
                </button>
              )}
            </>
          )}

          <button
            className="btn btn-sm btn-danger-subtle"
            onClick={() => void shutdownApp()}
            title="Detener el servidor en segundo plano y cerrar la aplicación"
          >
            <Power size={13} />
            Salir
          </button>
        </div>
      </header>

      {/* Stage 1: Clean App Welcome Screen */}
      {uiStage === 'welcome' && (
        <div className="launch-shell">
          <div className="launch-card">
            <div className="launch-hero-icon">
              <Camera size={30} />
            </div>

            <h2>Tu cámara lista en un clic</h2>
            <p className="launch-sub">
              Inicia la conexión para mostrar el código QR, escanéalo desde tu iPhone y el panel
              se abrirá automáticamente.
            </p>

            <div className="launch-pills">
              <span className="badge">
                {selectedIface?.kind === 'usb' ? (
                  <Usb size={13} color="#22c55e" />
                ) : (
                  <Wifi size={13} color="#38bdf8" />
                )}
                {selectedIface
                  ? selectedIface.kind === 'usb'
                    ? 'Cable USB detectado'
                    : `Red lista: ${selectedIface.name}`
                  : 'Detectando red...'}
              </span>
              <span className={`badge ${obsCount > 0 ? 'info' : ''}`}>
                <Monitor size={13} />
                {obsCount > 0 ? 'OBS listo y conectado' : 'OBS opcional'}
              </span>
              <button
                type="button"
                className={`badge badge-clickable ${vcamStatus.active ? 'usb' : ''}`}
                onClick={toggleVirtualCam}
                disabled={vcamBusy}
                title="Activar o desactivar Cámara Virtual directa para Discord, Zoom y Meet"
              >
                <Video size={13} />
                {vcamStatus.active
                  ? 'Discord / Zoom / Meet: Activa'
                  : 'Discord / Zoom / Meet en 1 clic'}
              </button>
            </div>

            <button
              className="btn primary btn-hero"
              onClick={() => setUiStage('qr')}
            >
              <QrCode size={18} />
              Iniciar conexión
            </button>

            <button
              className="btn btn-sm btn-ghost"
              onClick={() => setUiStage('panel')}
            >
              Abrir panel de controles directamente
            </button>
          </div>
        </div>
      )}

      {/* Stage 2: Focused QR Scan Screen */}
      {uiStage === 'qr' && (
        <div className="launch-shell">
          <div className="launch-card">
            <h2>Escanea con tu iPhone</h2>
            <p className="launch-sub">
              Abre la cámara de tu iPhone, apunta al código QR y toca el enlace para entrar en
              Safari.
            </p>

            {network && network.interfaces.length > 1 && (
              <div className="iface-tabs" style={{ marginBottom: 0 }}>
                {network.interfaces.map((iface, idx) => (
                  <button
                    key={iface.address}
                    className={`btn btn-sm ${idx === selectedIfaceIdx ? 'active' : ''}`}
                    onClick={() => setSelectedIfaceIdx(idx)}
                  >
                    {iface.kind === 'usb' ? <Usb size={14} color="#22c55e" /> : <Wifi size={14} />}
                    {iface.kind === 'usb' ? 'Cable USB' : iface.name}
                  </button>
                ))}
              </div>
            )}

            {selectedIface ? (
              <div className="launch-qr-box">
                <img src={selectedIface.qrDataUrl} alt="QR de conexión" />
              </div>
            ) : (
              <p className="launch-sub">No se detectó red activa. Revisa tu Wi-Fi o cable USB.</p>
            )}

            <div className="waiting-strip">
              <span className="pulse-dot" />
              Esperando conexión del iPhone...
            </div>

            {selectedIface && (
              <div className="launch-links">
                <div className="field">
                  <label>Enlace directo iPhone</label>
                  <div className="code-box">
                    <span>{selectedIface.camUrl}</span>
                    <button
                      className="btn btn-sm"
                      onClick={() => void copyText('cam-qr', selectedIface.camUrl)}
                    >
                      {copiedKey === 'cam-qr' ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                  </div>
                </div>

                <div className="field">
                  <label>URL para OBS Browser Source (1920×1080)</label>
                  <div className="code-box">
                    <span>{network?.obsUrl || 'http://localhost:3000/obs'}</span>
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        void copyText('obs-qr', network?.obsUrl || 'http://localhost:3000/obs')
                      }
                    >
                      {copiedKey === 'obs-qr' ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="launch-footer">
              <button className="btn btn-sm" onClick={() => setUiStage('welcome')}>
                <ArrowLeft size={14} />
                Volver
              </button>
              <button
                className="btn btn-sm"
                onClick={() => void loadNetwork(true)}
                disabled={refreshingNet}
              >
                <RefreshCw size={13} />
                {refreshingNet ? 'Actualizando...' : 'Actualizar red / USB'}
              </button>
              <button className="btn btn-sm" onClick={() => setUiStage('panel')}>
                Ver panel completo
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stage 3: Clean Live Control Panel (always mounted so <video>/<canvas> refs stay hot) */}
      <main className="grid" style={{ display: uiStage === 'panel' ? undefined : 'none' }}>
        {/* Left: Live Preview & On-Demand QR Drawer */}
        <div className="stack">
          {showQrDrawer && (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">
                  <QrCode size={17} color="#38bdf8" />
                  Conectar celular y OBS
                </h2>
                <button
                  className="btn btn-sm"
                  onClick={() => void loadNetwork(true)}
                  disabled={refreshingNet}
                >
                  <RefreshCw size={13} />
                  {refreshingNet ? 'Actualizando...' : 'Actualizar red / USB'}
                </button>
              </div>

              {network && network.interfaces.length > 1 && (
                <div className="iface-tabs">
                  {network.interfaces.map((iface, idx) => (
                    <button
                      key={iface.address}
                      className={`btn btn-sm ${idx === selectedIfaceIdx ? 'active' : ''}`}
                      onClick={() => setSelectedIfaceIdx(idx)}
                    >
                      {iface.kind === 'usb' ? (
                        <Usb size={14} color="#22c55e" />
                      ) : (
                        <Wifi size={14} />
                      )}
                      {iface.kind === 'usb' ? 'Cable USB' : iface.name}
                    </button>
                  ))}
                </div>
              )}

              {selectedIface && (
                <div className="qr-wrap">
                  <img
                    className="qr-img"
                    src={selectedIface.qrDataUrl}
                    alt="QR de conexión"
                  />
                  <div className="qr-details">
                    <div className="field">
                      <label>
                        Enlace iPhone ({selectedIface.kind === 'usb' ? 'Cable USB' : 'Wi-Fi'})
                      </label>
                      <div className="code-box">
                        <span>{selectedIface.camUrl}</span>
                        <button
                          className="btn btn-sm"
                          onClick={() => void copyText('cam', selectedIface.camUrl)}
                        >
                          {copiedKey === 'cam' ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      </div>
                    </div>

                    <div className="field">
                      <label>URL para OBS (Navegador 1920×1080)</label>
                      <div className="code-box">
                        <span>{network?.obsUrl || 'http://localhost:3000/obs'}</span>
                        <button
                          className="btn btn-sm"
                          onClick={() =>
                            void copyText('obs', network?.obsUrl || 'http://localhost:3000/obs')
                          }
                        >
                          {copiedKey === 'obs' ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </section>
          )}

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Camera size={17} color="#38bdf8" />
                Vista previa
              </h2>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className={`btn btn-sm ${visualConfig.objectFit === 'cover' ? 'active' : ''}`}
                  onClick={() =>
                    updateVisualImmediate({
                      objectFit: visualConfig.objectFit === 'cover' ? 'contain' : 'cover',
                    })
                  }
                  title="Alternar entre llenar todo el recuadro 16:9 o mostrar imagen sin recorte"
                >
                  {visualConfig.objectFit === 'cover' ? (
                    <Minimize2 size={14} />
                  ) : (
                    <Maximize2 size={14} />
                  )}
                  {visualConfig.objectFit === 'cover' ? 'Sin recorte' : 'Llenar cuadro'}
                </button>
                <button className="btn btn-sm" onClick={togglePreview}>
                  {previewEnabled ? <EyeOff size={14} /> : <Eye size={14} />}
                  {previewEnabled
                    ? 'Pausar previa'
                    : obsCount > 0
                      ? 'Ver previa'
                      : 'Activar previa'}
                </button>
              </div>
            </div>

            <div className="preview-box">
              <video
                ref={videoRef}
                className="preview-video"
                autoPlay
                playsInline
                muted
                onLoadedMetadata={(e) => {
                  void e.currentTarget.play().catch(() => undefined);
                }}
                onPlaying={() => {
                  clearFallbackTimer();
                  stopTcpPreview();
                  setPreviewHasStream(true);
                  setStreamRevision((prev) => prev + 1);
                }}
                style={{
                  ...videoStyle,
                  opacity: previewEnabled && previewHasStream ? 1 : 0,
                }}
              />

              <canvas
                ref={canvasRef}
                className="preview-video"
                style={{
                  ...canvasStyle,
                  opacity: previewEnabled && !previewHasStream && tcpHasStream ? 1 : 0,
                }}
              />

              {(!previewEnabled || (!previewHasStream && !tcpHasStream)) && (
                <div className="preview-empty" style={{ position: 'relative', zIndex: 2 }}>
                  {autoPausedForObs ? (
                    <>
                      <Leaf size={30} color="#22c55e" />
                      <strong style={{ color: '#e2e8f0' }}>
                        Modo Ahorro Wi-Fi activo: OBS recibe el 100% del ancho de banda
                      </strong>
                      <span style={{ fontSize: 13 }}>
                        Pausamos esta vista duplicada para liberar el Wi-Fi y que tu celular
                        codifique un solo stream fluido.
                      </span>
                      <button className="btn btn-sm" onClick={togglePreview} style={{ marginTop: 4 }}>
                        <Eye size={14} />
                        Ver previa temporal para encuadrar
                      </button>
                    </>
                  ) : !previewEnabled ? (
                    <>
                      <Smartphone size={32} color={vcamStatus.active ? '#22c55e' : '#64748b'} />
                      <strong>
                        {vcamStatus.active
                          ? 'Vista previa oculta aquí (Cámara Virtual sigue activa en Discord / Zoom / Meet)'
                          : 'Vista previa pausada (menor carga Wi-Fi y celular)'}
                      </strong>
                    </>
                  ) : cameraStatus.streaming ? (
                    <>
                      <Smartphone size={32} color="#38bdf8" />
                      <strong>Conectando imagen del iPhone...</strong>
                    </>
                  ) : (
                    <>
                      <Smartphone size={32} color="#64748b" />
                      <strong>iPhone aún no conectado</strong>
                      <button
                        className="btn btn-sm primary"
                        onClick={() => setUiStage('qr')}
                        style={{ marginTop: 4 }}
                      >
                        <QrCode size={14} />
                        Mostrar QR de conexión
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="stats-bar">
              <span>
                Resolución:{' '}
                <strong>
                  {displayResW > 0 && displayResH > 0 ? `${displayResW}×${displayResH}` : '—'}
                </strong>
              </span>
              <span>
                FPS:{' '}
                <strong>
                  {activeStats && activeStats.fps > 0
                    ? activeStats.fps
                    : cameraStatus.actualFps > 0
                      ? cameraStatus.actualFps
                      : '—'}
                </strong>
              </span>
              <span>
                Bitrate: <strong>{bitrateMbps ? `${bitrateMbps} Mbps` : '—'}</strong>
              </span>
              <span>
                Delay: <strong>{latencyMs !== null ? `~${latencyMs} ms` : '—'}</strong>
              </span>
              <span>
                Códec: <strong>{activeStats ? activeStats.codec : '—'}</strong>
              </span>
            </div>
          </section>
        </div>

        {/* Right: Streamlined Quality & Eco Controls */}
        <div className="stack">
          <section className={`card vcam-card ${vcamStatus.active ? 'vcam-card-active' : ''}`}>
            <div className="card-header" style={{ marginBottom: 10 }}>
              <h2 className="card-title">
                <Video size={17} color={vcamStatus.active ? '#22c55e' : '#38bdf8'} />
                Discord, Zoom, Meet y más
              </h2>
              <button
                className={`btn btn-sm ${vcamAutoStart ? 'active' : ''}`}
                onClick={toggleVcamAutoStart}
                title="Enciende automáticamente la Cámara Virtual apenas se conecte tu iPhone"
              >
                <Sparkles size={13} />
                Auto-activar
              </button>
            </div>

            <div className="vcam-actions-row">
              <button
                className={`btn ${vcamStatus.active ? 'btn-vcam-live' : 'primary'} vcam-main-btn`}
                onClick={toggleVirtualCam}
                disabled={vcamBusy}
              >
                {vcamStatus.active ? <VideoOff size={16} /> : <Video size={16} />}
                {vcamBusy
                  ? 'Iniciando Cámara Virtual...'
                  : vcamStatus.active
                    ? 'Cámara Virtual activa · Detener'
                    : 'Activar Cámara Virtual en 1 clic'}
              </button>

              <div className="vcam-res-toggle" title="Resolución de salida para videollamadas">
                <button
                  className={`btn btn-sm ${vcamPreset === '1080p' ? 'active' : ''}`}
                  onClick={() => changeVcamPreset('1080p')}
                  disabled={vcamBusy}
                >
                  1080p
                </button>
                <button
                  className={`btn btn-sm ${vcamPreset === '720p' ? 'active' : ''}`}
                  onClick={() => changeVcamPreset('720p')}
                  disabled={vcamBusy}
                >
                  720p
                </button>
              </div>
            </div>

            {vcamStatus.error ? (
              <div className="vcam-notice vcam-notice-err">{vcamStatus.error}</div>
            ) : vcamStatus.active ? (
              <div className="vcam-notice vcam-notice-live">
                <div>
                  Lista sin abrir OBS ({vcamStatus.width}×{vcamStatus.height}): elige{' '}
                  <strong>{vcamStatus.deviceName}</strong> en Discord, Zoom, Google Meet o Teams.
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => void copyText('vcam-name', vcamStatus.deviceName)}
                  title="Copiar nombre de la cámara"
                >
                  {copiedKey === 'vcam-name' ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </div>
            ) : (
              <p className="vcam-hint">
                Usa tu iPhone directo como webcam en cualquier app sin abrir ni configurar OBS
                Studio. Respeta tu rotación, espejo, zoom y color incluso con esta ventana
                minimizada.
              </p>
            )}
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">
                <Sliders size={17} color="#38bdf8" />
                Controles
              </h2>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className={`btn btn-sm ${cameraConfig.autoEcoMode ? 'active' : ''}`}
                  onClick={() =>
                    updateCameraImmediate({ autoEcoMode: !cameraConfig.autoEcoMode })
                  }
                  title="Apaga automáticamente la pantalla OLED del celular tras 12s"
                >
                  <BatteryCharging size={14} />
                  Auto-OLED
                </button>
                <button
                  className={`btn btn-sm ${cameraConfig.oledBlackout ? 'active' : ''}`}
                  onClick={() =>
                    updateCameraImmediate({ oledBlackout: !cameraConfig.oledBlackout })
                  }
                  disabled={!cameraStatus.connected}
                >
                  <Moon size={14} />
                  {cameraConfig.oledBlackout ? 'Encender pantalla' : 'Modo OLED'}
                </button>
              </div>
            </div>

            <div className="control-group">
              <div className="field">
                <label>Cámara</label>
                <div className="segmented">
                  <button
                    className={`btn ${cameraConfig.facingMode === 'environment' ? 'active' : ''}`}
                    onClick={() => updateCameraImmediate({ facingMode: 'environment' })}
                  >
                    Trasera (Principal)
                  </button>
                  <button
                    className={`btn ${cameraConfig.facingMode === 'user' ? 'active' : ''}`}
                    onClick={() => updateCameraImmediate({ facingMode: 'user' })}
                  >
                    Frontal
                  </button>
                </div>
              </div>

              <div className="field">
                <label>Calidad optimizada para Wi-Fi</label>
                <div className="segmented" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                  <button
                    className={`btn ${cameraConfig.preset === '720p30' ? 'active' : ''}`}
                    onClick={() => selectPreset('720p30')}
                  >
                    720p · 30fps (Eco Wi-Fi)
                  </button>
                  <button
                    className={`btn ${cameraConfig.preset === '720p60' ? 'active' : ''}`}
                    onClick={() => selectPreset('720p60')}
                  >
                    720p · 60fps (Muy fluido)
                  </button>
                  <button
                    className={`btn ${cameraConfig.preset === '1080p30' ? 'active' : ''}`}
                    onClick={() => selectPreset('1080p30')}
                  >
                    1080p HD · 30fps (Recomendado)
                  </button>
                  <button
                    className={`btn ${cameraConfig.preset === '1080p60' ? 'active' : ''}`}
                    onClick={() => selectPreset('1080p60')}
                  >
                    1080p · 60fps (HD Fluido)
                  </button>
                </div>
                <button
                  className={`btn btn-sm ${cameraConfig.preset === '4k30' ? 'active' : ''}`}
                  onClick={() => selectPreset('4k30')}
                  style={{ marginTop: 4 }}
                >
                  4K Ultra · 30fps (Requiere Wi-Fi 5GHz cercano o Cable USB)
                </button>
              </div>

              <div className="field">
                <label>Orientación (rotación instantánea por GPU en PC)</label>
                <div className="segmented" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                  <button
                    className={`btn btn-sm ${visualConfig.rotation === 0 ? 'active' : ''}`}
                    onClick={() => updateVisualImmediate({ rotation: 0 })}
                  >
                    Auto
                  </button>
                  <button
                    className={`btn btn-sm ${visualConfig.rotation !== 0 ? 'active' : ''}`}
                    onClick={() =>
                      updateVisualImmediate({
                        rotation: (((visualConfig.rotation + 90) % 360) as 0 | 90 | 180 | 270),
                      })
                    }
                  >
                    <RotateCw size={13} /> Rotar
                    {visualConfig.rotation !== 0 ? ` (${visualConfig.rotation}°)` : ''}
                  </button>
                  <button
                    className={`btn btn-sm ${visualConfig.mirrorX ? 'active' : ''}`}
                    onClick={() => updateVisualImmediate({ mirrorX: !visualConfig.mirrorX })}
                  >
                    <FlipHorizontal2 size={13} /> Espejo
                  </button>
                </div>
              </div>

              <div className="field">
                <div className="field-row">
                  <label>Zoom</label>
                  <span className="field-val">{cameraConfig.zoom.toFixed(1)}×</span>
                </div>
                <input
                  type="range"
                  min={cameraStatus.capabilities.zoom?.min ?? 1}
                  max={Math.min(4, cameraStatus.capabilities.zoom?.max ?? 3)}
                  step={cameraStatus.capabilities.zoom?.step ?? 0.1}
                  value={cameraConfig.zoom}
                  onChange={(e) => updateZoomSmooth(Number(e.target.value))}
                />
              </div>

              <details className="advanced-box">
                <summary>Ajustes avanzados (Bitrate Wi-Fi, Transporte y Color)</summary>
                <div className="advanced-body">
                  <div className="field">
                    <div className="field-row">
                      <label>Bitrate máximo (Wi-Fi ideal: 4.5 – 8.0 Mbps)</label>
                      <span className="field-val">
                        {(cameraConfig.maxBitrateKbps / 1000).toFixed(1)} Mbps
                      </span>
                    </div>
                    <input
                      type="range"
                      min={1500}
                      max={22000}
                      step={500}
                      value={cameraConfig.maxBitrateKbps}
                      onChange={(e) => updateBitrateSmooth(Number(e.target.value))}
                    />
                  </div>

                  <div className="field">
                    <label>Transporte de video</label>
                    <div className="segmented" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                      <button
                        className={`btn btn-sm ${cameraConfig.transportMode === 'auto' ? 'active' : ''}`}
                        onClick={() => updateCameraImmediate({ transportMode: 'auto' })}
                      >
                        Auto
                      </button>
                      <button
                        className={`btn btn-sm ${cameraConfig.transportMode === 'webrtc' ? 'active' : ''}`}
                        onClick={() => updateCameraImmediate({ transportMode: 'webrtc' })}
                      >
                        WebRTC P2P
                      </button>
                      <button
                        className={`btn btn-sm ${cameraConfig.transportMode === 'tcp' ? 'active' : ''}`}
                        onClick={() => updateCameraImmediate({ transportMode: 'tcp' })}
                      >
                        Túnel TCP HW
                      </button>
                    </div>
                  </div>

                  <div className="field">
                    <label>Ajuste en cuadro OBS</label>
                    <div className="segmented">
                      <button
                        className={`btn btn-sm ${visualConfig.objectFit === 'contain' ? 'active' : ''}`}
                        onClick={() => updateVisualImmediate({ objectFit: 'contain' })}
                      >
                        Completo (Sin recorte)
                      </button>
                      <button
                        className={`btn btn-sm ${visualConfig.objectFit === 'cover' ? 'active' : ''}`}
                        onClick={() => updateVisualImmediate({ objectFit: 'cover' })}
                      >
                        Llenar cuadro
                      </button>
                    </div>
                  </div>

                  <div className="field">
                    <div className="field-row">
                      <label>Brillo</label>
                      <span className="field-val">{visualConfig.brightness}%</span>
                    </div>
                    <input
                      type="range"
                      min={65}
                      max={140}
                      step={1}
                      value={visualConfig.brightness}
                      onChange={(e) => updateVisualSmooth({ brightness: Number(e.target.value) })}
                    />
                  </div>

                  <div className="field">
                    <div className="field-row">
                      <label>Contraste</label>
                      <span className="field-val">{visualConfig.contrast}%</span>
                    </div>
                    <input
                      type="range"
                      min={65}
                      max={145}
                      step={1}
                      value={visualConfig.contrast}
                      onChange={(e) => updateVisualSmooth({ contrast: Number(e.target.value) })}
                    />
                  </div>

                  <div className="field">
                    <div className="field-row">
                      <label>Saturación</label>
                      <span className="field-val">{visualConfig.saturation}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={170}
                      step={1}
                      value={visualConfig.saturation}
                      onChange={(e) => updateVisualSmooth({ saturation: Number(e.target.value) })}
                    />
                  </div>

                  <div className="segmented">
                    {cameraStatus.capabilities.torch && (
                      <button
                        className={`btn btn-sm ${cameraConfig.torch ? 'active' : ''}`}
                        onClick={() => updateCameraImmediate({ torch: !cameraConfig.torch })}
                        disabled={!cameraStatus.connected}
                      >
                        <Flashlight size={14} />
                        {cameraConfig.torch ? 'Apagar flash' : 'Linterna'}
                      </button>
                    )}

                    <button className="btn btn-sm" onClick={resetVisual}>
                      <RotateCcw size={13} />
                      Restablecer imagen
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
