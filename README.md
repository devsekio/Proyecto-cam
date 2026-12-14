# Proyecto-Cam — iPhone 16e como Webcam Local para PC y OBS Studio

Aplicación web 100% local construida en **Node.js + TypeScript + WebRTC** para usar tu **iPhone 16e** como cámara de alta calidad (1080p@60fps / 4K@30fps, códec H.264 acelerado por hardware) en tu **Lenovo IdeaPad Gaming** o **ThinkPad L14 Gen 2**, integrada directamente con **OBS Studio** (grabación y Cámara Virtual para Zoom, Discord, Meet y Teams).

---

## Características principales

- **100% red local y baja latencia (~50–120 ms)**: video WebRTC directo P2P entre el iPhone y la PC (sin servidores externos, sin marcas de agua, sin internet).
- **Doble puerto automático**:
  - `http://localhost:3000/obs` → Vista limpia y transparente para **OBS Browser Source** (sin errores de certificado SSL).
  - `http://localhost:3000/control` → Panel de control en la PC con QR dinámico, vista previa y telemetría.
  - `https://<IP-PC>:3443/cam` → Vista móvil HTTPS para Safari en el **iPhone 16e**.
- **Wi-Fi LAN + Cable USB-C**: detecta automáticamente la interfaz de red USB de Apple cuando conectas el iPhone por cable y regenera el certificado HTTPS al vuelo.
- **Controles remotos desde la PC**:
  - Cambio de cámara (Trasera 48MP Fusion / Frontal), resolución/FPS (`720p60`, `1080p30`, `1080p60`, `4K30`) y bitrate máximo (`2–20 Mbps`).
  - Zoom (nativo si Safari lo expone, o zoom digital fluido en `/obs`), linterna (si está disponible) y **Modo Pantalla Negra OLED** + **Screen Wake Lock** para evitar calentamiento y quemado de pantalla.
  - Encuadre y color sincronizados en tiempo real con OBS: espejo, volteo, rotación, recorte/paneo, brillo, contraste y saturación.

---

## Inicio rápido (Windows 10 / 11)

### Opción 1: Doble clic (recomendada para uso diario)
Ejecuta **`iniciar-camara.bat`** en la carpeta del proyecto. Compila si hace falta, levanta el servidor y abre automáticamente `http://localhost:3000/control`.

### Opción 2: Desde terminal
```powershell
npm install
npm run build
npm start
```

Para desarrollo con recarga en vivo:
```powershell
npm run dev
```

---

## Configuración paso a paso

### 1. Conectar el iPhone 16e por primera vez (Wi-Fi)
1. Asegúrate de que tu laptop y el iPhone estén en la misma red Wi-Fi (o conecta el cable USB-C; ver sección 3).
2. En el Panel de Control (`http://localhost:3000/control`), escanea el **código QR** con la cámara del iPhone y ábrelo en **Safari**.
3. **Aviso de certificado HTTPS local**: al ser una IP privada, Safari mostrará *"Esta conexión no es privada"*.
   - **Forma rápida**: toca **Mostrar detalles → Visitar este sitio web**.
   - **Forma permanente (opcional, cero avisos)**: toca el enlace **certificado local (.crt)** en el panel para instalar el perfil `Proyecto-Cam Local Root CA` en el iPhone, luego ve a **Ajustes → General → Información → Configuración de confianza de certificados** y activa la confianza para `Proyecto-Cam Local Root CA`.
4. Toca **"Iniciar cámara"** en Safari y permite el acceso a la cámara.

> **Firewall de Windows**: la primera vez que ejecutes Node.js, Windows Defender Firewall te pedirá permiso. Marca **Redes privadas** y haz clic en **Permitir acceso** para que el iPhone pueda conectarse al puerto `3443`.

---

### 2. Integrar con OBS Studio (Grabar + Cámara Virtual)
1. Abre **OBS Studio** en tu PC.
2. En **Fuentes**, haz clic en **`+` → Navegador (Browser Source)**.
3. Configura:
   - **URL**: `http://localhost:3000/obs`
   - **Ancho**: `1920`
   - **Alto**: `1080`
   - Marca **"Actualizar el navegador cuando la escena se active"** (opcional).
4. ¡Listo! Ya puedes grabar con la calidad del iPhone 16e.
5. Para usar el iPhone en **Zoom, Google Meet, Discord o Teams**:
   - En OBS haz clic en **"Iniciar cámara virtual"** (panel inferior derecho).
   - En Zoom/Discord/Meet selecciona **"OBS Virtual Camera"** como cámara.

> **Tip de rendimiento**: cuando ya tengas el encuadre listo en OBS (sobre todo en `4K @ 30fps` o `1080p @ 60fps`), puedes hacer clic en **"Pausar previa (ahorrar CPU)"** en `/control` y activar **"Modo negro OLED"** para que el iPhone transmita un único flujo directo a OBS con mínima temperatura y consumo.

---

### 3. Usar por cable USB-C (cero cortes, menor latencia y carga continua)
1. Instala **Dispositivos Apple (Apple Devices)** desde Microsoft Store (o iTunes) en Windows para contar con el driver `Apple Mobile Device Ethernet`.
2. Conecta el **iPhone 16e** a la laptop con cable USB-C y toca **"Confiar"** en el iPhone.
3. En el iPhone, activa **Ajustes → Punto de acceso personal → Permitir a otros conectarse** (si no quieres gastar datos móviles, puedes desactivar *Datos celulares* o mantener tu laptop priorizando Wi-Fi para internet).
4. En el Panel de Control (`http://localhost:3000/control`), haz clic en **"Actualizar red / USB"**.
5. Aparecerá la pestaña verde **`Cable USB (Recomendado)`** (`https://172.20.10.x:3443/cam`). Escanea ese QR: el video viajará 100% por el cable USB-C mientras el iPhone se mantiene cargado.

---

### 4. Usar el proyecto en tus dos laptops (IdeaPad Gaming y ThinkPad L14 Gen 2)
El proyecto es totalmente portable:
- Copia la carpeta `Proyecto-cam` (o clónala con Git) en la otra laptop.
- Ejecuta `iniciar-camara.bat`.
- Cada laptop genera sus propios certificados locales en `certs/` y guarda sus preferencias en `config.local.json`.
