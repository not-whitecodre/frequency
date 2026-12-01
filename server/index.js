import os from 'node:os';
import qrcode from 'qrcode-terminal';
import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3000;
const pin = process.env.ROOM_PIN || '';

// Private-range IPv4 addresses first: that's the router's LAN, not a VPN/docker bridge.
export function lanAddresses() {
  const found = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [x, y] = a.address.split('.').map(Number);
      const rank = x === 192 && y === 168 ? 0 : x === 10 ? 1 : x === 172 && y >= 16 && y <= 31 ? 2 : 3;
      found.push({ address: a.address, rank });
    }
  }
  return found.sort((a, b) => a.rank - b.rank).map((f) => f.address);
}

const { server } = createApp({ pin });

server.listen(port, '0.0.0.0', () => {
  const ips = lanAddresses();
  console.log('\n  LAN messenger is running (no internet needed)\n');
  if (ips.length === 0) {
    console.log(`  No network found. Connect to the router's Wi-Fi, then restart.\n  Local: http://localhost:${port}\n`);
    return;
  }
  for (const ip of ips) console.log(`  http://${ip}:${port}`);
  console.log(pin ? '\n  Room PIN is ON.\n' : '\n  Room PIN is off (set ROOM_PIN=1234 to require one).\n');
  console.log('  Scan to join:\n');
  qrcode.generate(`http://${ips[0]}:${port}`, { small: true });
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
