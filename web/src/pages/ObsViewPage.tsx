import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CAMERA_CONFIG,
  DEFAULT_CAMERA_STATUS,
  DEFAULT_VISUAL_CONFIG,
  type CameraConfig,
  type CameraStatus,
  type VisualConfig,
  type WsServerMessage,
} from '@shared/protocol';
import { SignalingClient } from '../webrtc/signalingClient';
import {
  buildVideoStyle,
  collectInboundVideoStats,
  createLocalPeerConnection,
  type StatsTracker,
} from '../webrtc/rtcHelpers';
import { TcpStreamReceiver } from '../webrtc/tcpStream';

const AUTO_FALLBACK_TIMEOUT_MS = 3500;

export function ObsViewPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const tcpReceiverRef = useRef<TcpStreamReceiver | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const statsTrackerRef = useRef<StatsTracker>({ lastBytes: 0, lastTimestamp: 0 });
  const modeRef = useRef<CameraConfig['transportMode']>('auto');
  const streamingRef = useRef(false);

  const [webrtcPlaying, setWebrtcPlaying] = useState(false);
  const [tcpPlaying, setTcpPlaying] = useState(false);
  const [visualConfig, setVisualConfig] = useState<VisualConfig>({ ...DEFAULT_VISUAL_CONFIG });
  const [cameraConfig, setCameraConfig] = useState<CameraConfig>({ ...DEFAULT_CAMERA_CONFIG });
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>({ ...DEFAULT_CAMERA_STATUS });

  useEffect(() => {
    document.body.classList.add('obs-mode');
    return () => {
      document.body.classList.remove('obs-mode');
    };
  }, []);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const stopTcp = useCallback(() => {
    tcpReceiverRef.current?.stop();
    tcpReceiverRef.current = null;
    setTcpPlaying(false);
  }, []);

  const closePeer = useCallback(() => {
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
    setWebrtcPlaying(false);
  }, []);

  const startTcp = useCallback(() => {
    if (tcpReceiverRef.current) return;
    closePeer();
    signalingRef.current?.send({ type: 'viewer-leave' });

    const receiver = new TcpStreamReceiver(
      'obs',
      () => canvasRef.current,
      {
        onFirstFrame: () => setTcpPlaying(true),
        onStats: (stats) => {
          signalingRef.current?.send({ type: 'obs-stats', stats });
        },
        onDisconnect: () => setTcpPlaying(false),
      },
    );
    tcpReceiverRef.current = receiver;
    receiver.start();
  }, [closePeer]);

  const scheduleAutoFallback = useCallback(() => {
    clearFallbackTimer();
    if (modeRef.current !== 'auto') return;
    fallbackTimerRef.current = window.setTimeout(() => {
      if (modeRef.current === 'auto' && !tcpReceiverRef.current) {
        const playing = Boolean(videoRef.current && videoRef.current.videoWidth > 0);
        if (!playing) {
          startTcp();
        }
      }
    }, AUTO_FALLBACK_TIMEOUT_MS);
  }, [clearFallbackTimer, startTcp]);

  const handleOffer = useCallback(
    async (fromId: string, sdp: RTCSessionDescriptionInit) => {
      const signaling = signalingRef.current;
      if (!signaling || modeRef.current === 'tcp') return;

      stopTcp();
      closePeer();
      const pc = createLocalPeerConnection();
      pcRef.current = pc;

      pc.ontrack = (event) => {
        const stream = event.streams[0] || new MediaStream([event.track]);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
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

      pc.oniceconnectionstatechange = () => {
        if (modeRef.current === 'auto' && pc.iceConnectionState === 'failed') {
          startTcp();
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const queued = pendingIceRef.current;
      pendingIceRef.current = [];
      for (const cand of queued) {
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => undefined);
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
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

      scheduleAutoFallback();
    },
    [closePeer, scheduleAutoFallback, startTcp, stopTcp],
  );

  const applyTransportMode = useCallback(
    (mode: CameraConfig['transportMode'], isStreaming: boolean) => {
      modeRef.current = mode;
      clearFallbackTimer();
      if (mode === 'tcp') {
        if (isStreaming) startTcp();
        else closePeer();
      } else if (mode === 'webrtc') {
        stopTcp();
        if (isStreaming && !pcRef.current) {
          signalingRef.current?.send({ type: 'viewer-join' });
        }
      } else if (isStreaming) {
        if (!pcRef.current && !tcpReceiverRef.current) {
          signalingRef.current?.send({ type: 'viewer-join' });
          scheduleAutoFallback();
        }
      }
    },
    [clearFallbackTimer, closePeer, scheduleAutoFallback, startTcp, stopTcp],
  );

  useEffect(() => {
    const signaling = new SignalingClient('obs');
    signalingRef.current = signaling;

    const offMsg = signaling.onMessage((msg: WsServerMessage) => {
      switch (msg.type) {
        case 'state-sync': {
          setVisualConfig(msg.state.visualConfig);
          setCameraConfig(msg.state.cameraConfig);
          setCameraStatus(msg.state.cameraStatus);
          streamingRef.current = msg.state.cameraStatus.streaming;
          applyTransportMode(msg.state.cameraConfig.transportMode, msg.state.cameraStatus.streaming);
          break;
        }
        case 'visual-config': {
          setVisualConfig(msg.config);
          break;
        }
        case 'camera-config': {
          const prevMode = modeRef.current;
          setCameraConfig(msg.config);
          // CRITICAL: Only touch transport when transportMode itself changed!
          if (prevMode !== msg.config.transportMode) {
            applyTransportMode(msg.config.transportMode, streamingRef.current);
          }
          break;
        }
        case 'camera-status': {
          const wasStreaming = streamingRef.current;
          setCameraStatus(msg.status);
          streamingRef.current = msg.status.streaming;
          if (msg.status.streaming) {
            if (modeRef.current === 'tcp') {
              startTcp();
            } else if (!wasStreaming && !pcRef.current && !tcpReceiverRef.current) {
              signaling.send({ type: 'viewer-join' });
              if (modeRef.current === 'auto') scheduleAutoFallback();
            }
          } else {
            clearFallbackTimer();
            stopTcp();
          }
          break;
        }
        case 'camera-ready': {
          if (modeRef.current !== 'tcp') {
            stopTcp();
            signaling.send({ type: 'viewer-join' });
          }
          break;
        }
        case 'camera-disconnected': {
          streamingRef.current = false;
          clearFallbackTimer();
          closePeer();
          stopTcp();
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

    const statsTimer = window.setInterval(async () => {
      if (tcpReceiverRef.current) return;
      const pc = pcRef.current;
      if (!pc) return;
      try {
        const stats = await collectInboundVideoStats(pc, statsTrackerRef.current);
        signaling.send({ type: 'obs-stats', stats });
      } catch {
        // Ignore transient stats errors
      }
    }, 1500);

    return () => {
      window.clearInterval(statsTimer);
      clearFallbackTimer();
      offMsg();
      signaling.disconnect();
      closePeer();
      stopTcp();
    };
  }, [
    applyTransportMode,
    clearFallbackTimer,
    closePeer,
    handleOffer,
    scheduleAutoFallback,
    startTcp,
    stopTcp,
  ]);

  const extraZoom = cameraStatus.capabilities.zoom ? 1 : cameraConfig.zoom;
  const autoRotation = cameraStatus.autoRotation ?? 0;
  const videoStyle = buildVideoStyle(
    visualConfig,
    extraZoom,
    false,
    autoRotation,
    'obs-viewport',
  );
  const canvasStyle = buildVideoStyle(visualConfig, extraZoom, false, 0, 'obs-viewport');
  const hasStream = webrtcPlaying || tcpPlaying;

  return (
    <div className="obs-stage">
      <video
        ref={videoRef}
        className="obs-video"
        autoPlay
        playsInline
        muted
        onLoadedMetadata={(e) => {
          void e.currentTarget.play().catch(() => undefined);
        }}
        onPlaying={() => {
          clearFallbackTimer();
          stopTcp();
          setWebrtcPlaying(true);
        }}
        style={{
          ...videoStyle,
          opacity: webrtcPlaying ? 1 : 0,
        }}
      />

      <canvas
        ref={canvasRef}
        className="obs-video"
        style={{
          ...canvasStyle,
          opacity: !webrtcPlaying && tcpPlaying ? 1 : 0,
        }}
      />

      {!hasStream && visualConfig.showStandbyOverlay && (
        <div className="obs-standby">
          <strong>Esperando cámara del iPhone...</strong>
          <small>Abre http://localhost:3000/control</small>
        </div>
      )}
    </div>
  );
}
