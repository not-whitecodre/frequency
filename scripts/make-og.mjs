// Renders the share image (the preview shown when the site is linked on WhatsApp, X, LinkedIn,
// Slack and so on): cloudflare/landing/og.svg -> og.png, 1200 x 630.
//
//   node scripts/make-og.mjs
//
// Needs the `sharp` package (it comes with wrangler's dependencies). The PNG is committed, so this
// only needs running when the artwork changes. The text uses the Lato font installed on the machine
// rendering it, because SVG renderers can't read the site's web fonts.

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cloudflare/landing');
const svg = readFileSync(path.join(dir, 'og.svg'));
const out = path.join(dir, 'og.png');

await sharp(svg, { density: 96 }).resize(1200, 630).png({ compressionLevel: 9, effort: 10 }).toFile(out);
console.log(`Wrote ${path.relative(process.cwd(), out)} (${Math.round(statSync(out).size / 1024)} KB)`);
