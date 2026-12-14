# Proyecto-Cam — Tu iPhone como Webcam HD Inalámbrica para PC y OBS Studio

Aplicación **100% local** construida en **Node.js + TypeScript + React + WebRTC / WebCodecs** para usar tu **iPhone** como cámara web de alta definición (`720p`, `1080p @ 30/60 fps`, `4K @ 30 fps`) con **latencia ultrabaja (~4–15 ms en red local)**, aceleración por hardware **H.264 (Apple VideoToolbox)** y **mínimo consumo de batería y temperatura** en el celular.

Funciona sin internet, sin cuentas externas, sin marcas de agua y se integra de forma directa con **OBS Studio** (grabación, streaming y *Cámara Virtual* para Discord, Zoom, Google Meet y Teams).

---

## Características principales

- **Experiencia tipo Aplicación de Escritorio**:
  - Se abre directamente en su propia ventana limpia de aplicación (Brave / Chrome / Edge `--app`) **sin dejar terminales negras abiertas**.
  - Flujo de inicio simplificado: **Iniciar conexión → Escanear QR → Panel en vivo automático**, con botón **Salir** integrado para apagar el servidor en segundo plano en un clic.
- **Optimizado para Wi-Fi fluido y Cable USB-C**:
  - **Motor principal WebRTC P2P** con priorización de candidatos IPv4 locales directos (evita demoras de mDNS `.local`), perfiles **H.264 Constrained High / Baseline por hardware** y modo `maintain-framerate` para mantener **30/60 fps estables** sobre Wi-Fi.
  - **Túnel TCP H.264 por Hardware (fallback automático)**: si un firewall o red bloquea UDP, conmuta automáticamente a un túnel WebSocket binario impulsado por **WebCodecs (`VideoEncoder` en Web Worker → `VideoDecoder` en PC)** sin caer a compresión MJPEG por CPU.
- **Mínima exigencia para tu celular (Ahorro Inteligente)**:
  - **Un solo stream activo**: cuando OBS está abierto, el panel de control pausa automáticamente su vista previa duplicada (y también cuando la ventana pasa a segundo plano) para que el iPhone codifique un único flujo de video y libere el canal Wi-Fi.
  - **Modo Pantalla Negra OLED + Wake Lock**: apaga los píxeles OLED en el iPhone, pausa el renderizado local y reduce el muestreo de sensores sin cortar la transmisión.
  - **Procesamiento visual en la GPU de la PC**: rotación (`90° / 180° / 270°` con ajuste exacto de relación `16:9`), espejo, encuadre (`Sin recorte` / `Llenar cuadro`), brillo, contraste y saturación procesados en la PC con `0%` de costo extra en el celular.

---

## Inicio rápido (Windows 10 / 11)

### Uso diario en cualquier PC (Modo Aplicación)
Haz doble clic directamente en **`Proyecto-Cam.vbs`** (puedes enviarle un acceso directo al Escritorio o anclarlo):
1. Si es una PC nueva donde recién descargaste el repositorio, instala automáticamente `node_modules` la primera vez; en usos posteriores arranca al instante (`dist/`, `certs/` y `config.local.json` ya viajan listos en el repositorio).
2. Levanta el servidor local en segundo plano de forma 100% invisible (sin abrir ventanas de consola) y abre **Proyecto-Cam** como una ventana de aplicación independiente (detecta automáticamente Brave, Chrome o Edge).
3. Pulsa **"Iniciar conexión"**, escanea el **código QR** con tu iPhone y el panel en vivo se abrirá automáticamente.
4. Al terminar, pulsa **"Salir"** arriba a la derecha para cerrar la aplicación y apagar el servidor en segundo plano.

*(Desde terminal también puedes abrir el modo aplicación ejecutando `npm run app`).*

### Uso desde terminal (Desarrollo)
```powershell
# Instalar dependencias
npm install

# Ejecutar en modo desarrollo con recarga en vivo (Vite + tsx)
npm run dev

# Verificar tipos TypeScript (cliente + servidor)
npm run typecheck

# Compilar versión optimizada de producción en dist/
npm run build

# Ejecutar servidor compilado mostrando logs y QR en consola
npm start
```

---

## Guía de configuración paso a paso

### 1. Conectar el iPhone por Wi-Fi
1. Conecta tu PC y tu iPhone a la **misma red Wi-Fi**.
2. Abre **`Proyecto-Cam.vbs`** y pulsa **"Iniciar conexión"**.
3. Escanea el **código QR** con la app Cámara del iPhone para abrirlo en **Safari** (`https://<IP-PC>:3443/cam`).
4. **Aviso de certificado HTTPS local** *(requerido por iOS para habilitar la cámara en IPs privadas)*:
   - **Opción rápida**: en Safari toca **Mostrar detalles → Visitar este sitio web**.
   - **Opción permanente (sin avisos futuros)**: descarga e instala el certificado local desde `http://<IP-PC>:3000/cert/ca.crt` en el iPhone y actívalo en **Ajustes → General → Información → Configuración de confianza de certificados**.
5. Toca **"Iniciar cámara"** en el iPhone.
6. *(Opcional)* Activa **Pantalla OLED** en el celular o **Modo OLED** desde la PC para dejar la pantalla del iPhone apagada y fresca durante sesiones largas.

> **Nota sobre Firewall de Windows**: la primera vez que inicies el proyecto, si Windows Defender Firewall solicita permiso para Node.js o tu navegador, marca **Redes privadas** (y públicas si usas Hotspot) y pulsa **Permitir acceso**.

---

### 2. Usar en Discord, Zoom, Google Meet o Teams (Directo en 1 clic, sin abrir OBS)
1. En el panel de **Proyecto-Cam** (o desde la barra superior), pulsa **"Activar Cámara Virtual en 1 clic"** *(también puedes activar **"Auto-activar"** para que encienda sola cada vez que conectes tu iPhone)*.
2. Abre **Discord**, **Zoom**, **Google Meet**, **Microsoft Teams** o cualquier otra app y selecciona **`OBS Virtual Camera`** como cámara.
3. ¡Listo! No necesitas abrir ni configurar OBS Studio. Respeta en tiempo real tu rotación, espejo, zoom y ajustes de color, incluso si minimizas la ventana de Proyecto-Cam.

*(Requisito único en una PC nueva: tener OBS Studio instalado en Windows al menos una vez para que el driver de cámara del sistema esté registrado).*

---

### 3. Conectar con OBS Studio (Grabación, Streaming y Escenas)
1. En **OBS Studio**, ve al panel **Fuentes** y haz clic en **`+` → Navegador (Browser Source)**.
2. Configura los siguientes valores:
   - **URL**: `http://localhost:3000/obs`
   - **Ancho**: `1920`
   - **Alto**: `1080`
3. Acepta. En cuanto OBS se conecte, el panel de control activará el **Modo Ahorro Wi-Fi** (pausando la vista previa duplicada del panel para dedicar el 100% de fluidez a OBS; puedes pulsar *"Ver previa"* temporalmente cuando quieras ajustar el encuadre).

---

### 4. Conexión opcional por Cable USB-C (Cero interferencias + Carga continua)
1. Instala **Dispositivos Apple (Apple Devices)** desde Microsoft Store (o iTunes) para disponer del controlador de red USB de Apple en Windows.
2. Conecta el iPhone por cable USB-C a la PC y pulsa **"Confiar"** en el teléfono.
3. En el iPhone, activa **Ajustes → Punto de acceso personal → Permitir a otros conectarse**.
4. En Proyecto-Cam haz clic en **"Actualizar red / USB"** y selecciona la pestaña **`Cable USB`** (`https://172.20.10.x:3443/cam`). Escanea ese QR para transmitir 100% por cable.

---

## Arquitectura y estructura del repositorio

El proyecto utiliza una arquitectura de **doble puerto local** (`HTTP :3000` para OBS/Panel en `localhost` sin fricción de certificados SSL, y `HTTPS :3443` con CA local autogenerada para cumplir el contexto seguro exigido por Safari iOS):

```text
Proyecto-cam/
├── Proyecto-Cam.vbs              # Lanzador autónomo Modo Aplicación en Windows (sin consola)
├── config.local.json             # Preferencias guardadas (calidad, orientación, encuadre, color)
├── certs/                        # CA local y certificados HTTPS portables entre tus PCs
├── dist/                         # Aplicación web y servidor precompilados listos para usar
├── shared/
│   └── protocol.ts               # Tipos compartidos, presets Wi-Fi y contratos WebSocket
├── server/
│   ├── index.ts                  # Servidor dual HTTP/HTTPS, API REST y cierre limpio (/api/shutdown)
│   ├── certs.ts                  # Gestión y renovación automática multi-IP de certificados TLS
│   ├── network.ts                # Detección inteligente de interfaces USB / Wi-Fi / Ethernet + QR
│   ├── signaling.ts              # Hub WebSocket (/ws), sincronización de estado y resolución mDNS -> IPv4
│   └── streamRelay.ts            # Relé binario de baja latencia (/stream) con control de keyframes H.264
└── web/
    ├── index.html                # Entrada SPA adaptable (escritorio, OBS transparente y móvil iOS)
    └── src/
        ├── App.tsx               # Enrutador ligero por ruta (/control, /obs, /cam)
        ├── styles.css            # Estilos del panel, inicio tipo app, vista limpia OBS y HUD móvil
        ├── pages/
        │   ├── ControlPage.tsx   # Interfaz de PC: bienvenida, QR, vista previa, ahorro Wi-Fi y controles
        │   ├── ObsViewPage.tsx   # Escena transparente 100vw×100vh para OBS Browser Source
        │   └── CameraPage.tsx    # Captura iOS Safari, reemplazo de pista en vivo y ahorro OLED
        └── webrtc/
            ├── signalingClient.ts # Cliente WebSocket con reconexión exponencial automática
            ├── rtcHelpers.ts      # Negociación WebRTC, H.264 HW, telemetría y geometría GPU 90°/270°
            ├── tcpProtocol.ts     # Protocolo binario H.264/JPEG y Web Worker de codificación WebCodecs
            └── tcpStream.ts       # Emisor y receptor H.264 por hardware sobre túnel TCP (/stream)
```

### Portabilidad entre varias PCs (Repositorio Privado)
- Al incluir `dist/`, `config.local.json` y `certs/` en tu repositorio privado:
  - En cualquier PC nueva (con **Node.js** instalado) basta con clonar o descargar el repositorio y hacer doble clic en **`Proyecto-Cam.vbs`**.
  - Todas tus PCs comparten la misma autoridad certificadora local (`certs/ca-cert.pem`): si instalas el perfil de confianza una vez en tu iPhone, funcionará en todas tus laptops automáticamente (el servidor añade las nuevas IPs locales al certificado al vuelo).
