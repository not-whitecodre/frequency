import os from 'node:os';

// Interfaces that are never "the Wi-Fi everyone else is on": containers, VMs, VPNs.
const VIRTUAL = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|utun|wg|zt|tailscale|cni|flannel|llw|awdl|anpi|bridge)/i;
// Real Wi-Fi first (wlan0, wlp1s0, Android hotspot ap0/swlan0), then wired.
const WIFI = /^(wl|wlan|swlan|ap\d|en\d.*wifi)/i;
const WIRED = /^(en|eth)/i;

function privateRank(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  return 3;
}

// Returns IPv4 addresses people on the same network can reach, best guess first.
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const kind = WIFI.test(name) ? 0 : WIRED.test(name) ? 1 : 2;
      found.push({ address: a.address, name, kind, rank: privateRank(a.address) });
    }
  }
  return found
    .sort((x, y) => x.kind - y.kind || x.rank - y.rank)
    .map(({ address, name }) => ({ address, name }));
}

// HOST_IP lets the person running it pin the address when auto-detection guesses wrong.
export function publicUrls(port, env = process.env, interfaces) {
  const ips = env.HOST_IP ? [{ address: env.HOST_IP }] : lanAddresses(interfaces);
  return ips.map(({ address }) => `http://${address}:${port}`);
}
