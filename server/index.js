import path from 'node:path';
import qrcode from 'qrcode-terminal';
import { createApp } from './app.js';
import { publicUrls } from './network.js';

const port = Number(process.env.PORT) || 3000;
const urls = () => publicUrls(port);
// Spaces are saved here and reloaded on start. Set DATA_FILE=none for a throwaway server.
const dataFile = process.env.DATA_FILE === 'none' ? null : path.resolve(process.env.DATA_FILE ?? 'data/state.json');

// Public (internet) mode. PUBLIC_MODE=1 marks this as an online server; TRUST_PROXY=1 reads client
// addresses from X-Forwarded-For (set it when behind a TLS proxy, which hosting platforms provide).
const flag = (v) => v === '1' || v === 'true';
const publicMode = flag(process.env.PUBLIC_MODE);
const limits = {};
if (process.env.MAX_SPACES) limits.maxSpaces = Number(process.env.MAX_SPACES);

const { server, persist, restored } = createApp({
  urls: publicMode ? () => [] : urls, // a public server is reached by its web address, not a LAN IP
  stateFile: dataFile,
  publicMode,
  trustProxy: flag(process.env.TRUST_PROXY),
  maxPerIp: Number(process.env.MAX_PER_IP) || 30,
  hubOptions: { limits },
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${port} is busy. Try another one, for example: PORT=3001 npm start\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(port, '0.0.0.0', () => {
  const list = urls();
  if (publicMode) {
    console.log(`\n  Frequency is running in public mode on port ${port}.\n`);
    if (dataFile) console.log(`  Saving to ${dataFile}${restored ? ` (restored ${restored} space${restored === 1 ? '' : 's'})` : ''}\n`);
    return;
  }
  console.log('\n  Frequency is running. No internet needed.\n');
  if (dataFile) console.log(`  Saving to ${dataFile}${restored ? ` (restored ${restored} space${restored === 1 ? '' : 's'})` : ''}\n`);
  if (list.length === 0) {
    console.log("  No Wi-Fi or network found. Connect this device to the router (or turn on its hotspot), then restart.");
    console.log(`  On this device only: http://localhost:${port}\n`);
    return;
  }
  console.log('  People on the same Wi-Fi can open:\n');
  console.log(`    ${list[0]}`);
  for (const other of list.slice(1)) console.log(`    ${other}   (other network)`);
  console.log('\n  Or scan:\n');
  qrcode.generate(list[0], { small: true });
  console.log('  Wrong address? Set it yourself: HOST_IP=192.168.0.12 npm start\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    persist.flush();
    server.close();
    process.exit(0);
  });
}
