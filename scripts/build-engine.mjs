// Bundles server/engine.js + hub.js into one plain script that defines
// globalThis.FrequencyEngine, for engines without modules or Node (QuickJS).
import { build } from 'esbuild';

const outfile = process.argv[2] ?? 'dist/engine.js';
await build({
  entryPoints: ['server/engine.js'],
  bundle: true,
  format: 'iife',
  globalName: 'FrequencyEngine',
  target: 'es2020',
  platform: 'neutral',
  legalComments: 'none',
  outfile,
});
console.log(`Built ${outfile}`);
