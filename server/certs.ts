import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works both from server/ (tsx) and dist/server/ (compiled)
const ROOT_DIR =
  path.basename(path.dirname(__dirname)) === 'dist'
    ? path.resolve(__dirname, '../..')
    : path.resolve(__dirname, '..');

const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const CA_KEY_PATH = path.join(CERTS_DIR, 'ca-key.pem');
const CA_CERT_PATH = path.join(CERTS_DIR, 'ca-cert.pem');
const SERVER_KEY_PATH = path.join(CERTS_DIR, 'server-key.pem');
const SERVER_CERT_PATH = path.join(CERTS_DIR, 'server-cert.pem');
const META_PATH = path.join(CERTS_DIR, 'meta.json');

export interface CertBundle {
  key: string;
  cert: string;
  keyPath: string;
  certPath: string;
  caCertPath: string | null;
  mode: 'mkcert' | 'local-ca';
  ips: string[];
  regenerated: boolean;
}

export function collectCurrentIPs(): string[] {
  const ips = new Set<string>(['127.0.0.1']);
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) {
        ips.add(entry.address);
      }
    }
  }
  return Array.from(ips).sort();
}

function tryMkcert(ips: string[]): boolean {
  try {
    execFileSync('mkcert', ['-version'], { stdio: 'ignore' });
  } catch {
    return false;
  }

  try {
    const args = ['-key-file', SERVER_KEY_PATH, '-cert-file', SERVER_CERT_PATH, 'localhost', ...ips];
    execFileSync('mkcert', args, { stdio: 'ignore' });
    fs.writeFileSync(
      META_PATH,
      JSON.stringify({ mode: 'mkcert', ips, generatedAt: new Date().toISOString() }, null, 2),
    );
    return true;
  } catch {
    return false;
  }
}

function generateFastRsaKeyPair(): {
  publicKey: forge.pki.rsa.PublicKey;
  privateKey: forge.pki.rsa.PrivateKey;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return {
    publicKey: forge.pki.publicKeyFromPem(publicKey) as forge.pki.rsa.PublicKey,
    privateKey: forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey,
  };
}

function loadOrCreateLocalCA(): { caKey: forge.pki.rsa.PrivateKey; caCert: forge.pki.Certificate } {
  if (fs.existsSync(CA_KEY_PATH) && fs.existsSync(CA_CERT_PATH)) {
    const caKey = forge.pki.privateKeyFromPem(
      fs.readFileSync(CA_KEY_PATH, 'utf8'),
    ) as forge.pki.rsa.PrivateKey;
    const caCert = forge.pki.certificateFromPem(fs.readFileSync(CA_CERT_PATH, 'utf8'));
    return { caKey, caCert };
  }

  const keys = generateFastRsaKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(8));

  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);

  const attrs = [
    { name: 'commonName', value: 'Proyecto-Cam Local Root CA' },
    { name: 'organizationName', value: 'Proyecto-Cam Local' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);

  cert.sign(keys.privateKey, forge.md.sha256.create());

  fs.writeFileSync(CA_KEY_PATH, forge.pki.privateKeyToPem(keys.privateKey));
  fs.writeFileSync(CA_CERT_PATH, forge.pki.certificateToPem(cert));

  return { caKey: keys.privateKey, caCert: cert };
}

function generateLocalServerCert(ips: string[]): void {
  const { caKey, caCert } = loadOrCreateLocalCA();
  const keys = generateFastRsaKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '02' + forge.util.bytesToHex(forge.random.getBytesSync(8));

  // iOS Safari requires leaf TLS certificates to be valid for <= 825 days
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  cert.setSubject([
    { name: 'commonName', value: ips[ips.length - 1] || 'localhost' },
    { name: 'organizationName', value: 'Proyecto-Cam Local' },
  ]);
  cert.setIssuer(caCert.subject.attributes);

  const altNames: Array<{ type: number; value?: string; ip?: string }> = [
    { type: 2, value: 'localhost' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];

  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    {
      name: 'keyUsage',
      digitalSignature: true,
      keyEncipherment: true,
      critical: true,
    },
    {
      name: 'extKeyUsage',
      serverAuth: true,
    },
    {
      name: 'subjectAltName',
      altNames,
    },
    { name: 'subjectKeyIdentifier' },
  ]);

  cert.sign(caKey, forge.md.sha256.create());

  fs.writeFileSync(SERVER_KEY_PATH, forge.pki.privateKeyToPem(keys.privateKey));
  fs.writeFileSync(SERVER_CERT_PATH, forge.pki.certificateToPem(cert));
  fs.writeFileSync(
    META_PATH,
    JSON.stringify({ mode: 'local-ca', ips, generatedAt: new Date().toISOString() }, null, 2),
  );
}

export function ensureLocalCerts(force = false): CertBundle {
  fs.mkdirSync(CERTS_DIR, { recursive: true });
  const currentIPs = collectCurrentIPs();
  let previousIPs: string[] = [];

  if (
    fs.existsSync(SERVER_KEY_PATH) &&
    fs.existsSync(SERVER_CERT_PATH) &&
    fs.existsSync(META_PATH)
  ) {
    try {
      const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8')) as {
        mode?: string;
        ips?: string[];
        generatedAt?: string;
      };
      const savedIPs = Array.isArray(meta.ips) ? meta.ips : [];
      previousIPs = savedIPs;
      const allCovered = currentIPs.every((ip) => savedIPs.includes(ip));
      const ageMs = Date.now() - new Date(meta.generatedAt || 0).getTime();
      const notExpired = ageMs < 300 * 24 * 60 * 60 * 1000;

      if (!force && allCovered && notExpired) {
        return {
          key: fs.readFileSync(SERVER_KEY_PATH, 'utf8'),
          cert: fs.readFileSync(SERVER_CERT_PATH, 'utf8'),
          keyPath: SERVER_KEY_PATH,
          certPath: SERVER_CERT_PATH,
          caCertPath: fs.existsSync(CA_CERT_PATH) ? CA_CERT_PATH : null,
          mode: meta.mode === 'mkcert' ? 'mkcert' : 'local-ca',
          ips: savedIPs,
          regenerated: false,
        };
      }
    } catch {
      // Regenerate below
    }
  }

  // Merge previous PCs' IPs with current PC's IPs (up to 24), always preserving all current IPs
  const currentSet = new Set(currentIPs);
  const historicalOnly = previousIPs.filter((ip) => !currentSet.has(ip));
  const maxHistorical = Math.max(0, 24 - currentIPs.length);
  const targetIPs = [...historicalOnly.slice(-maxHistorical), ...currentIPs].sort();

  console.log(`[certs] Generando certificados HTTPS locales para IPs: ${targetIPs.join(', ')}`);
  const usedMkcert = tryMkcert(targetIPs);
  if (!usedMkcert) {
    generateLocalServerCert(targetIPs);
  }

  return {
    key: fs.readFileSync(SERVER_KEY_PATH, 'utf8'),
    cert: fs.readFileSync(SERVER_CERT_PATH, 'utf8'),
    keyPath: SERVER_KEY_PATH,
    certPath: SERVER_CERT_PATH,
    caCertPath: fs.existsSync(CA_CERT_PATH) ? CA_CERT_PATH : null,
    mode: usedMkcert ? 'mkcert' : 'local-ca',
    ips: targetIPs,
    regenerated: true,
  };
}

export function getRootDir(): string {
  return ROOT_DIR;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const force = process.argv.includes('--force');
  const bundle = ensureLocalCerts(force);
  console.log(`[certs] Certificados listos (modo: ${bundle.mode}) -> ${bundle.certPath}`);
}
