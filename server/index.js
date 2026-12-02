import path from 'node:path';
import qrcode from 'qrcode-terminal';
import { createApp } from './app.js';
import { publicUrls } from './network.js';

const port = Number(process.env.PORT) || 3000;
const urls = () => publicUrls(port);
// Spaces are saved here and reloaded on start. Set DATA_FILE=none for a throwaway server.
const dataFile = process.env.DATA_FILE === 'none' ? null : path.resolve(process.env.DATA_FILE ?? 'data/state.json');

const { server, persist, restored } = createApp({ urls, stateFile: dataFile });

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
