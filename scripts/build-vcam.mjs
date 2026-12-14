import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const csPath = path.join(rootDir, 'server', 'vcam', 'ProyectoCamVcam.cs');
const outDir = path.join(rootDir, 'dist', 'vcam');
const exePath = path.join(outDir, 'ProyectoCamVcam.exe');

if (process.platform !== 'win32') {
  console.log('[build:vcam] Omitido (solo requerido en Windows).');
  process.exit(0);
}

const windir = process.env.WINDIR || 'C:\\Windows';
const candidates = [
  path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];

const csc = candidates.find((p) => fs.existsSync(p));
if (!csc) {
  console.warn('[build:vcam] No se encontró csc.exe; se compilará bajo demanda al iniciar Cámara Virtual.');
  process.exit(0);
}

fs.mkdirSync(outDir, { recursive: true });
execFileSync(
  csc,
  ['/nologo', '/optimize+', '/unsafe', '/target:exe', `/out:${exePath}`, csPath],
  { stdio: 'inherit', windowsHide: true },
);
console.log(`[build:vcam] Compilado correctamente: ${exePath}`);
