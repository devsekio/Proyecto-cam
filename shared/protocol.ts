export type ClientRole = 'camera' | 'obs' | 'control';

export type QualityPreset = '720p30' | '720p60' | '1080p30' | '1080p60' | '4k30';

export type FacingMode = 'environment' | 'user';

export type TransportMode = 'auto' | 'tcp' | 'webrtc';

export interface PresetSpec {
  id: QualityPreset;
  label: string;
  width: number;
  height: number;
  fps: number;
  recommendedBitrateKbps: number;
}

export const QUALITY_PRESETS: Record<QualityPreset, PresetSpec> = {
  '720p30': {
    id: '720p30',
    label: '720p @ 30 fps (Eco)',
    width: 1280,
    height: 720,
    fps: 30,
    recommendedBitrateKbps: 3000,
  },
  '720p60': {
    id: '720p60',
    label: '720p @ 60 fps',
    width: 1280,
    height: 720,
    fps: 60,
    recommendedBitrateKbps: 4500,
  },
  '1080p30': {
    id: '1080p30',
    label: '1080p @ 30 fps (HD)',
    width: 1920,
    height: 1080,
    fps: 30,
    recommendedBitrateKbps: 5500,
  },
  '1080p60': {
    id: '1080p60',
    label: '1080p @ 60 fps',
    width: 1920,
    height: 1080,
    fps: 60,
    recommendedBitrateKbps: 7500,
  },
  '4k30': {
    id: '4k30',
    label: '4K @ 30 fps (Ultra)',
    width: 3840,
    height: 2160,
    fps: 30,
    recommendedBitrateKbps: 12000,
  },
};

export interface CameraConfig {
  facingMode: FacingMode;
  preset: QualityPreset;
  maxBitrateKbps: number;
  zoom: number;
  torch: boolean;
  oledBlackout: boolean;
  autoEcoMode: boolean;
  transportMode: TransportMode;
}

export interface VisualConfig {
  mirrorX: boolean;
  flipY: boolean;
  rotation: 0 | 90 | 180 | 270;
  digitalZoom: number;
  panX: number;
  panY: number;
  brightness: number;
  contrast: number;
  saturation: number;
  objectFit: 'cover' | 'contain';
  showStandbyOverlay: boolean;
}

export interface CameraCapabilities {
  zoom?: { min: number; max: number; step: number };
  torch: boolean;
  wakeLockSupported: boolean;
}

export interface CameraStatus {
  connected: boolean;
  streaming: boolean;
  actualWidth: number;
  actualHeight: number;
  actualFps: number;
  facingMode: FacingMode;
  wakeLockActive: boolean;
  oledBlackout: boolean;
  autoRotation?: 0 | 90 | 180 | 270;
  activeEncoders?: number;
  tcpLatencyMs?: number | null;
  capabilities: CameraCapabilities;
  deviceLabel?: string;
  error?: string | null;
}

export interface StreamStats {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  rttMs: number | null;
  packetsLost: number;
  codec: string;
  connectionState: string;
  iceState?: string;
  updatedAt: number;
}

export interface NetworkInterfaceInfo {
  name: string;
  address: string;
  kind: 'usb' | 'wifi' | 'ethernet' | 'other';
  label: string;
  camUrl: string;
  qrDataUrl: string;
  priority: number;
}

export interface NetworkApiResponse {
  httpPort: number;
  httpsPort: number;
  obsUrl: string;
  controlUrl: string;
  certDownloadPath: string;
  certMode: 'mkcert' | 'local-ca';
  interfaces: NetworkInterfaceInfo[];
}

export const DEFAULT_CAMERA_CONFIG: CameraConfig = {
  facingMode: 'environment',
  preset: '1080p30',
  maxBitrateKbps: 5500,
  zoom: 1,
  torch: false,
  oledBlackout: false,
  autoEcoMode: false,
  transportMode: 'auto',
};

export const DEFAULT_VISUAL_CONFIG: VisualConfig = {
  mirrorX: false,
  flipY: false,
  rotation: 0,
  digitalZoom: 1,
  panX: 0,
  panY: 0,
  brightness: 100,
  contrast: 100,
  saturation: 100,
  objectFit: 'contain',
  showStandbyOverlay: false,
};

export const DEFAULT_CAMERA_STATUS: CameraStatus = {
  connected: false,
  streaming: false,
  actualWidth: 0,
  actualHeight: 0,
  actualFps: 0,
  facingMode: 'environment',
  wakeLockActive: false,
  oledBlackout: false,
  autoRotation: 0,
  activeEncoders: 0,
  capabilities: {
    torch: false,
    wakeLockSupported: false,
  },
  error: null,
};

export interface StateSnapshot {
  cameraConfig: CameraConfig;
  visualConfig: VisualConfig;
  cameraStatus: CameraStatus;
  obsCount: number;
  obsStats: StreamStats | null;
}

export type WsClientMessage =
  | { type: 'register'; role: ClientRole }
  | { type: 'viewer-join'; fullQuality?: boolean }
  | { type: 'viewer-quality'; fullQuality: boolean }
  | { type: 'viewer-leave' }
  | { type: 'rtc-offer'; targetId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'rtc-answer'; targetId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'rtc-ice'; targetId: string; candidate: RTCIceCandidateInit }
  | { type: 'update-camera-config'; patch: Partial<CameraConfig> }
  | { type: 'update-visual-config'; patch: Partial<VisualConfig> }
  | { type: 'reset-visual-config' }
  | { type: 'camera-status'; status: Partial<CameraStatus> }
  | { type: 'obs-stats'; stats: StreamStats }
  | { type: 'request-reconnect' }
  | { type: 'ping' };

export type WsServerMessage =
  | { type: 'registered'; clientId: string; role: ClientRole }
  | { type: 'state-sync'; state: StateSnapshot }
  | { type: 'camera-config'; config: CameraConfig }
  | { type: 'visual-config'; config: VisualConfig }
  | { type: 'camera-status'; status: CameraStatus }
  | { type: 'obs-stats'; stats: StreamStats | null; obsCount: number }
  | { type: 'viewer-join'; viewerId: string; viewerRole?: ClientRole; fullQuality?: boolean }
  | { type: 'viewer-quality'; viewerId: string; fullQuality: boolean }
  | { type: 'viewer-leave'; viewerId: string }
  | { type: 'camera-ready'; cameraId: string }
  | { type: 'camera-disconnected' }
  | { type: 'rtc-offer'; fromId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'rtc-answer'; fromId: string; sdp: RTCSessionDescriptionInit }
  | { type: 'rtc-ice'; fromId: string; candidate: RTCIceCandidateInit }
  | { type: 'pong' };

export type VirtualCamPreset = '1080p' | '720p';

export interface VirtualCamStatus {
  supported: boolean;
  driverInstalled: boolean;
  deviceName: string;
  active: boolean;
  starting: boolean;
  width: number;
  height: number;
  fps: number;
  receivingLiveFrames: boolean;
  framesWritten: number;
  error: string | null;
}

