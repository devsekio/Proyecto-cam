import os from 'node:os';
import QRCode from 'qrcode';
import type { NetworkInterfaceInfo } from '../shared/protocol.js';

interface RawInterface {
  name: string;
  address: string;
  kind: NetworkInterfaceInfo['kind'];
  label: string;
  priority: number;
}

const VIRTUAL_IGNORE_REGEX =
  /(vethernet|wsl|hyper-v|virtualbox|vmware|docker|tailscale|zerotier|loopback|teredo|isatap|hamachi)/i;

const APPLE_USB_REGEX = /(apple|iphone|mobile device|rndis|usb ethernet)/i;
const WIFI_REGEX = /(wi-?fi|wlan|wireless|inal[aá]mbric)/i;
const ETHERNET_REGEX = /(ethernet|lan|realtek|intel.*gigabit)/i;

function classifyInterface(
  name: string,
  address: string,
): Pick<RawInterface, 'kind' | 'label' | 'priority'> | null {
  if (address.startsWith('169.254.') || address === '127.0.0.1') {
    return null;
  }

  // iPhone USB Tethering on Windows uses an Apple Mobile Device Ethernet / RNDIS adapter
  if (APPLE_USB_REGEX.test(name) || (address.startsWith('172.20.10.') && !WIFI_REGEX.test(name))) {
    return {
      kind: 'usb',
      label: `Cable USB iPhone (${name})`,
      priority: 1,
    };
  }

  if (VIRTUAL_IGNORE_REGEX.test(name) || address.startsWith('192.168.56.')) {
    return {
      kind: 'other',
      label: `Red virtual (${name})`,
      priority: 4,
    };
  }

  if (WIFI_REGEX.test(name)) {
    const isIphoneHotspot = address.startsWith('172.20.10.');
    return {
      kind: 'wifi',
      label: isIphoneHotspot ? `Hotspot Wi-Fi iPhone (${name})` : `Wi-Fi local (${name})`,
      priority: 2,
    };
  }

  if (ETHERNET_REGEX.test(name)) {
    return {
      kind: 'ethernet',
      label: `Ethernet local (${name})`,
      priority: 2,
    };
  }

  return {
    kind: 'other',
    label: `Red local (${name})`,
    priority: 3,
  };
}

export function getLocalIPv4Interfaces(): RawInterface[] {
  const netIfaces = os.networkInterfaces();
  const results: RawInterface[] = [];

  for (const [name, entries] of Object.entries(netIfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const classified = classifyInterface(name, entry.address);
      if (!classified) continue;

      results.push({
        name,
        address: entry.address,
        ...classified,
      });
    }
  }

  results.sort((a, b) => a.priority - b.priority || a.address.localeCompare(b.address));

  // Keep virtual interfaces only if no real USB/Wi-Fi/Ethernet interface was found
  const primary = results.filter((item) => item.priority <= 3);
  return primary.length > 0 ? primary : results;
}

export async function getNetworkInterfacesWithQR(
  httpsPort: number,
): Promise<NetworkInterfaceInfo[]> {
  const raw = getLocalIPv4Interfaces();
  const list: NetworkInterfaceInfo[] = [];

  for (const item of raw) {
    const camUrl = `https://${item.address}:${httpsPort}/cam`;
    const qrDataUrl = await QRCode.toDataURL(camUrl, {
      width: 280,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    });

    list.push({
      ...item,
      camUrl,
      qrDataUrl,
    });
  }

  return list;
}
