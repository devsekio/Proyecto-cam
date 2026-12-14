import type { VisualConfig } from '@shared/protocol';

const VCAM_WORKER_SCRIPT = `
const VERT_SRC = \`#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
void main() {
  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
\`;

const FRAG_SRC = \`#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform vec2 u_outSize;
uniform vec2 u_srcSize;
uniform int u_rot;
uniform vec2 u_scale;
uniform vec2 u_pan;
uniform int u_cover;
uniform vec3 u_bcs; // brightness, contrast, saturation

out vec4 fragColor;

vec3 sampleStageRgb(float stageX, float stageY) {
  float nx = (stageX / u_outSize.x) - 0.5;
  float ny = (stageY / u_outSize.y) - 0.5;

  bool quarter = (u_rot == 90 || u_rot == 270);
  float boxW = quarter ? u_outSize.y : u_outSize.x;
  float boxH = quarter ? u_outSize.x : u_outSize.y;

  float px = nx * u_outSize.x - (u_pan.x * 0.01) * boxW;
  float py = ny * u_outSize.y - (u_pan.y * 0.01) * boxH;

  float ux = px;
  float uy = py;
  if (u_rot == 90) {
    ux = py;
    uy = -px;
  } else if (u_rot == 180) {
    ux = -px;
    uy = -py;
  } else if (u_rot == 270) {
    ux = -py;
    uy = px;
  }

  float bx = (ux / boxW) / u_scale.x;
  float by = (uy / boxH) / u_scale.y;

  float srcAspect = u_srcSize.x / max(1.0, u_srcSize.y);
  float boxAspect = boxW / max(1.0, boxH);
  float ratio = srcAspect / boxAspect;

  float u = bx + 0.5;
  float v = by + 0.5;

  if (u_cover == 1) {
    if (srcAspect > boxAspect) {
      u = (bx / ratio) + 0.5;
    } else {
      v = (by * ratio) + 0.5;
    }
  } else {
    if (srcAspect > boxAspect) {
      v = (by * ratio) + 0.5;
    } else {
      u = (bx / ratio) + 0.5;
    }
  }

  if (u < 0.0 || u > 1.0 || v < 0.0 || v > 1.0) {
    return vec3(0.0);
  }

  vec3 c = texture(u_tex, vec2(u, v)).rgb;
  c = c * u_bcs.x;
  c = (c - 0.5) * u_bcs.y + 0.5;
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, u_bcs.z);
  return clamp(c, 0.0, 1.0);
}

float rgbToY(vec3 c) {
  return (16.0 + 219.0 * dot(c, vec3(0.2126, 0.7152, 0.0722))) / 255.0;
}

vec2 rgbToUV(vec3 c) {
  float u = (128.0 + 224.0 * dot(c, vec3(-0.114572, -0.385428, 0.5))) / 255.0;
  float v = (128.0 + 224.0 * dot(c, vec3(0.5, -0.454153, -0.045847))) / 255.0;
  return vec2(u, v);
}

void main() {
  int px = int(gl_FragCoord.x);
  int py = int(gl_FragCoord.y);
  int outH = int(u_outSize.y);

  if (py < outH) {
    float y = float(py) + 0.5;
    float xBase = float(px * 4);
    float y0 = rgbToY(sampleStageRgb(xBase + 0.5, y));
    float y1 = rgbToY(sampleStageRgb(xBase + 1.5, y));
    float y2 = rgbToY(sampleStageRgb(xBase + 2.5, y));
    float y3 = rgbToY(sampleStageRgb(xBase + 3.5, y));
    fragColor = vec4(y0, y1, y2, y3);
  } else {
    int chromaRow = py - outH;
    float y0 = float(chromaRow * 2) + 0.5;
    float y1 = y0 + 1.0;
    float xBase = float(px * 4);

    vec3 avg0 = 0.25 * (
      sampleStageRgb(xBase + 0.5, y0) +
      sampleStageRgb(xBase + 1.5, y0) +
      sampleStageRgb(xBase + 0.5, y1) +
      sampleStageRgb(xBase + 1.5, y1)
    );
    vec3 avg1 = 0.25 * (
      sampleStageRgb(xBase + 2.5, y0) +
      sampleStageRgb(xBase + 3.5, y0) +
      sampleStageRgb(xBase + 2.5, y1) +
      sampleStageRgb(xBase + 3.5, y1)
    );

    vec2 uv0 = rgbToUV(avg0);
    vec2 uv1 = rgbToUV(avg1);
    fragColor = vec4(uv0.x, uv0.y, uv1.x, uv1.y);
  }
}
\`;

let ws = null;
let wsReady = false;
let running = false;
let track = null;
let loopToken = 0;
let inFlight = 0;
let lastAckAt = 0;
let lastFrameSentAt = 0;

let outW = 1920;
let outH = 1080;
let targetFps = 30;
let skipAutoRot = false;
let autoRotation = 0;
let extraZoom = 1;
let visual = {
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
};

let glCanvas = null;
let gl = null;
let glProg = null;
let glTex = null;
let glVao = null;
let uniforms = null;
let nv12Buf = null;

function initWebGL(w, h) {
  const packW = Math.floor(w / 4);
  const packH = Math.floor((h * 3) / 2);
  if (gl && glCanvas && glCanvas.width === packW && glCanvas.height === packH) {
    if (!nv12Buf || nv12Buf.byteLength !== packW * packH * 4) {
      nv12Buf = new Uint8Array(packW * packH * 4);
    }
    return true;
  }

  if (gl) {
    try {
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } catch {}
    gl = null;
  }

  glCanvas = new OffscreenCanvas(packW, packH);
  gl = glCanvas.getContext('webgl2', {
    alpha: false,
    depth: false,
    stencil: false,
    antialias: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return false;

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
  const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) return false;

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    return false;
  }

  glProg = prog;
  glVao = gl.createVertexArray();
  glTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 4);

  uniforms = {
    tex: gl.getUniformLocation(prog, 'u_tex'),
    outSize: gl.getUniformLocation(prog, 'u_outSize'),
    srcSize: gl.getUniformLocation(prog, 'u_srcSize'),
    rot: gl.getUniformLocation(prog, 'u_rot'),
    scale: gl.getUniformLocation(prog, 'u_scale'),
    pan: gl.getUniformLocation(prog, 'u_pan'),
    cover: gl.getUniformLocation(prog, 'u_cover'),
    bcs: gl.getUniformLocation(prog, 'u_bcs'),
  };

  nv12Buf = new Uint8Array(packW * packH * 4);
  return true;
}

function renderSourceAndSend(source, srcW, srcH) {
  if (!ws || !wsReady || ws.readyState !== WebSocket.OPEN) return;
  if (!srcW || !srcH) return;

  const now = performance.now();
  const minInterval = (1000 / Math.max(15, targetFps)) * 0.85;
  if (now - lastFrameSentAt < minInterval) return;

  // Backpressure: allow at most 2 frames in flight unless ACK stalled > 160ms
  if (inFlight >= 2 && now - lastAckAt < 160) return;
  if (ws.bufferedAmount > outW * outH * 3) return;

  if (!initWebGL(outW, outH) || !gl || !glProg || !nv12Buf) return;

  const packW = glCanvas.width;
  const packH = glCanvas.height;

  gl.viewport(0, 0, packW, packH);
  gl.useProgram(glProg);
  gl.bindVertexArray(glVao);

  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

  const effectiveRot =
    visual.rotation !== 0 ? visual.rotation : skipAutoRot ? 0 : autoRotation;
  const totalZoom = Math.max(1, visual.digitalZoom * extraZoom);
  const sx = (visual.mirrorX ? -1 : 1) * totalZoom;
  const sy = (visual.flipY ? -1 : 1) * totalZoom;

  gl.uniform1i(uniforms.tex, 0);
  gl.uniform2f(uniforms.outSize, outW, outH);
  gl.uniform2f(uniforms.srcSize, srcW, srcH);
  gl.uniform1i(uniforms.rot, effectiveRot);
  gl.uniform2f(uniforms.scale, sx, sy);
  gl.uniform2f(uniforms.pan, visual.panX || 0, visual.panY || 0);
  gl.uniform1i(uniforms.cover, visual.objectFit === 'cover' ? 1 : 0);
  gl.uniform3f(
    uniforms.bcs,
    (visual.brightness || 100) / 100,
    (visual.contrast || 100) / 100,
    (visual.saturation === undefined ? 100 : visual.saturation) / 100,
  );

  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.readPixels(0, 0, packW, packH, gl.RGBA, gl.UNSIGNED_BYTE, nv12Buf);

  inFlight++;
  lastFrameSentAt = now;
  if (lastAckAt === 0) lastAckAt = now;
  ws.send(nv12Buf);
}

function stopTrackLoop() {
  loopToken++;
  if (track) {
    try {
      track.stop();
    } catch {}
    track = null;
  }
}

function openWs(wsUrl) {
  closeWs();
  if (!running) return;

  const sock = new WebSocket(wsUrl);
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) return;
    wsReady = true;
    inFlight = 0;
    lastAckAt = performance.now();
  };

  sock.onmessage = (ev) => {
    if (ev.data === 'K') {
      inFlight = Math.max(0, inFlight - 1);
      lastAckAt = performance.now();
      return;
    }
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'format') {
        if (typeof msg.width === 'number' && msg.width >= 320) outW = msg.width & ~3;
        if (typeof msg.height === 'number' && msg.height >= 240) outH = msg.height & ~1;
        if (typeof msg.fps === 'number' && msg.fps >= 15) targetFps = msg.fps;
        self.postMessage({ type: 'format', width: outW, height: outH, fps: targetFps });
      } else if (msg.type === 'stopped') {
        running = false;
        stopTrackLoop();
        closeWs();
        self.postMessage({ type: 'server-stopped' });
      }
    } catch {}
  };

  sock.onclose = () => {
    if (ws === sock) {
      ws = null;
      wsReady = false;
      if (running) {
        setTimeout(() => openWs(wsUrl), 900);
      }
    }
  };

  sock.onerror = () => {
    try {
      sock.close();
    } catch {}
  };
}

function closeWs() {
  wsReady = false;
  if (ws) {
    const old = ws;
    ws = null;
    old.onclose = null;
    old.onerror = null;
    old.onmessage = null;
    try {
      old.close();
    } catch {}
  }
}

async function runTrackProcessor(incomingTrack, token) {
  if (typeof self.MediaStreamTrackProcessor !== 'function') {
    self.postMessage({ type: 'need-bitmap-fallback' });
    return;
  }

  let reader;
  try {
    const proc = new self.MediaStreamTrackProcessor({ track: incomingTrack });
    reader = proc.readable.getReader();
  } catch {
    self.postMessage({ type: 'need-bitmap-fallback' });
    return;
  }

  while (running && token === loopToken) {
    let res;
    try {
      res = await reader.read();
    } catch {
      break;
    }
    if (!res || res.done || !res.value) break;
    const frame = res.value;
    try {
      if (running && token === loopToken) {
        const fw = frame.displayWidth || frame.codedWidth;
        const fh = frame.displayHeight || frame.codedHeight;
        renderSourceAndSend(frame, fw, fh);
      }
    } finally {
      frame.close();
    }
  }
}

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'start') {
    running = true;
    if (typeof msg.width === 'number') outW = msg.width;
    if (typeof msg.height === 'number') outH = msg.height;
    if (typeof msg.fps === 'number') targetFps = msg.fps;
    openWs(msg.wsUrl);
    return;
  }

  if (msg.type === 'stop') {
    running = false;
    stopTrackLoop();
    closeWs();
    return;
  }

  if (msg.type === 'visual') {
    if (msg.visual) visual = msg.visual;
    if (typeof msg.autoRotation === 'number') autoRotation = msg.autoRotation;
    if (typeof msg.extraZoom === 'number') extraZoom = msg.extraZoom;
    return;
  }

  if (msg.type === 'set-track') {
    stopTrackLoop();
    skipAutoRot = Boolean(msg.skipAutoRot);
    if (msg.track) {
      track = msg.track;
      const myToken = loopToken;
      runTrackProcessor(track, myToken);
    } else if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'standby' }));
    }
    return;
  }

  if (msg.type === 'bitmap') {
    skipAutoRot = Boolean(msg.skipAutoRot);
    const bmp = msg.bitmap;
    if (bmp) {
      try {
        renderSourceAndSend(bmp, bmp.width, bmp.height);
      } finally {
        bmp.close();
      }
    }
    return;
  }

  if (msg.type === 'standby') {
    stopTrackLoop();
    if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'standby' }));
    }
  }
};
`;

export class VirtualCamFeeder {
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private running = false;
  private currentSourceKind: 'none' | 'webrtc' | 'tcp' = 'none';
  private currentTrackId: string | null = null;
  private tcpCaptureStream: MediaStream | null = null;
  private bitmapFallbackTimer: number | null = null;
  private getFallbackElement: (() => HTMLVideoElement | HTMLCanvasElement | null) | null = null;
  private fallbackSkipAutoRot = false;
  private onServerStopped?: () => void;
  private onFormatChange?: (width: number, height: number, fps: number) => void;

  constructor(callbacks?: {
    onServerStopped?: () => void;
    onFormatChange?: (width: number, height: number, fps: number) => void;
  }) {
    this.onServerStopped = callbacks?.onServerStopped;
    this.onFormatChange = callbacks?.onFormatChange;
  }

  public start(options: { width: number; height: number; fps: number }): void {
    if (!this.worker) {
      const blob = new Blob([VCAM_WORKER_SCRIPT], { type: 'application/javascript' });
      this.workerUrl = URL.createObjectURL(blob);
      this.worker = new Worker(this.workerUrl);

      this.worker.onmessage = (ev) => {
        const msg = ev.data as {
          type?: string;
          width?: number;
          height?: number;
          fps?: number;
        };
        if (msg?.type === 'need-bitmap-fallback') {
          this.startBitmapFallbackLoop();
        } else if (msg?.type === 'server-stopped') {
          this.running = false;
          this.currentSourceKind = 'none';
          this.currentTrackId = null;
          this.releaseTcpCaptureStream();
          this.stopBitmapFallbackLoop();
          this.onServerStopped?.();
        } else if (
          msg?.type === 'format' &&
          typeof msg.width === 'number' &&
          typeof msg.height === 'number' &&
          typeof msg.fps === 'number'
        ) {
          this.onFormatChange?.(msg.width, msg.height, msg.fps);
        }
      };
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/vcam`;

    this.running = true;
    this.currentSourceKind = 'none';
    this.currentTrackId = null;

    this.worker.postMessage({
      type: 'start',
      wsUrl,
      width: options.width,
      height: options.height,
      fps: options.fps,
    });
  }

  public updateVisual(
    visual: VisualConfig,
    autoRotation: 0 | 90 | 180 | 270,
    extraZoom: number,
  ): void {
    this.worker?.postMessage({
      type: 'visual',
      visual,
      autoRotation,
      extraZoom,
    });
  }

  public syncSource(params: {
    webrtcActive: boolean;
    webrtcTrack?: MediaStreamTrack | null;
    tcpActive: boolean;
    videoEl: HTMLVideoElement | null;
    canvasEl: HTMLCanvasElement | null;
    fps: number;
  }): void {
    if (!this.running || !this.worker) return;

    const directTrack =
      params.webrtcTrack && params.webrtcTrack.readyState === 'live'
        ? params.webrtcTrack
        : null;
    const domStream = (params.videoEl?.srcObject as MediaStream | null) ?? null;
    const videoTrack = directTrack ?? domStream?.getVideoTracks?.()[0] ?? null;

    if ((params.webrtcActive || directTrack) && videoTrack && videoTrack.readyState === 'live') {
      if (this.currentSourceKind === 'webrtc' && this.currentTrackId === videoTrack.id) {
        return;
      }
      this.releaseTcpCaptureStream();
      this.stopBitmapFallbackLoop();
      this.currentSourceKind = 'webrtc';
      this.currentTrackId = videoTrack.id;
      this.getFallbackElement = () => params.videoEl;
      this.fallbackSkipAutoRot = false;

      const cloned = videoTrack.clone();
      this.worker.postMessage(
        {
          type: 'set-track',
          track: cloned,
          skipAutoRot: false,
        },
        [cloned],
      );
      return;
    }

    if (params.tcpActive && params.canvasEl && typeof params.canvasEl.captureStream === 'function') {
      if (this.currentSourceKind === 'tcp') {
        return;
      }
      this.releaseTcpCaptureStream();
      this.stopBitmapFallbackLoop();
      const captured = params.canvasEl.captureStream(Math.max(15, params.fps));
      const canvasTrack = captured.getVideoTracks()[0] ?? null;
      if (canvasTrack) {
        this.tcpCaptureStream = captured;
        this.currentSourceKind = 'tcp';
        this.currentTrackId = canvasTrack.id;
        this.getFallbackElement = () => params.canvasEl;
        this.fallbackSkipAutoRot = false;

        const cloned = canvasTrack.clone();
        this.worker.postMessage(
          {
            type: 'set-track',
            track: cloned,
            skipAutoRot: false,
          },
          [cloned],
        );
        return;
      }
    }

    if (this.currentSourceKind !== 'none') {
      this.currentSourceKind = 'none';
      this.currentTrackId = null;
      this.releaseTcpCaptureStream();
      this.stopBitmapFallbackLoop();
      this.worker.postMessage({ type: 'standby' });
    }
  }

  public stop(): void {
    this.running = false;
    this.currentSourceKind = 'none';
    this.currentTrackId = null;
    this.releaseTcpCaptureStream();
    this.stopBitmapFallbackLoop();

    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'stop' });
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }

    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
  }

  private releaseTcpCaptureStream(): void {
    if (this.tcpCaptureStream) {
      for (const t of this.tcpCaptureStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore
        }
      }
      this.tcpCaptureStream = null;
    }
  }

  private startBitmapFallbackLoop(): void {
    this.stopBitmapFallbackLoop();
    if (!this.running) return;
    let busy = false;
    this.bitmapFallbackTimer = window.setInterval(() => {
      if (!this.running || !this.worker || busy) return;
      const el = this.getFallbackElement?.();
      if (!el) return;
      if (el instanceof HTMLVideoElement && (el.readyState < 2 || el.videoWidth === 0)) return;
      if (el instanceof HTMLCanvasElement && el.width === 0) return;

      busy = true;
      createImageBitmap(el)
        .then((bitmap) => {
          if (!this.running || !this.worker) {
            bitmap.close();
            return;
          }
          this.worker.postMessage(
            {
              type: 'bitmap',
              bitmap,
              skipAutoRot: this.fallbackSkipAutoRot,
            },
            [bitmap],
          );
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, 33);
  }

  private stopBitmapFallbackLoop(): void {
    if (this.bitmapFallbackTimer !== null) {
      window.clearInterval(this.bitmapFallbackTimer);
      this.bitmapFallbackTimer = null;
    }
  }
}
