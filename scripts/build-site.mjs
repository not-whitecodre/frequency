// Assembles the hosted site (what Cloudflare serves) into dist-site/:
//   /                 the landing page      (cloudflare/landing/)
//   /app/             the chat itself       (public/index.html)
//   /app.css, /js/... the chat's files, at the root where its pages expect them (public/)
//   /frequency.apk    the Android app, copied from the latest release build
//
//   node scripts/build-site.mjs [outDir] [--skip-apk]
//
// The APK is not committed to git. Build it first (see README, "Release build"), or pass
// --skip-apk for a site without the download (local testing).

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const skipApk = args.includes('--skip-apk');
const out = path.resolve(args.find((a) => !a.startsWith('--')) ?? path.join(root, 'dist-site'));
const apkSource = path.join(root, 'android-host/android/app/build/outputs/apk/release/app-release.apk');

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, 'app'), { recursive: true });

// The chat: everything in public/ at the root, and its page at /app/.
for (const name of readdirSync(path.join(root, 'public'))) {
  if (name === 'index.html') continue;
  cpSync(path.join(root, 'public', name), path.join(out, name), { recursive: true });
}
cpSync(path.join(root, 'public/index.html'), path.join(out, 'app/index.html'));

// The landing page and its files.
cpSync(path.join(root, 'cloudflare/landing'), out, { recursive: true });

// The Android download.
let facts = { APK_SIZE: '', APK_VERSION: '', APK_SHA: '' };
if (existsSync(apkSource)) {
  const bytes = readFileSync(apkSource);
  cpSync(apkSource, path.join(out, 'frequency.apk'));
  const gradle = readFileSync(path.join(root, 'android-host/android/app/build.gradle'), 'utf8');
  facts = {
    APK_SIZE: `${(statSync(apkSource).size / 1e6).toFixed(1)} MB`,
    APK_VERSION: gradle.match(/versionName\s+"([^"]+)"/)?.[1] ?? '',
    APK_SHA: createHash('sha256').update(bytes).digest('hex'),
  };
} else if (!skipApk) {
  console.error(`\nNo release APK at ${path.relative(root, apkSource)}.\nBuild it first (README: "Release build"), or run with --skip-apk for a site without the download.\n`);
  process.exit(1);
} else {
  console.warn('Building without the Android download (--skip-apk).');
}

// The site's own address, for the tags that need a full web address (the share image). It's the
// address the app connects to by default (public/js/config.js), unless SITE_URL says otherwise.
const config = readFileSync(path.join(root, 'public/js/config.js'), 'utf8');
const siteUrl = (process.env.SITE_URL ?? config.match(/DEFAULT_ONLINE_URL\s*=\s*'([^']*)'/)?.[1] ?? '').replace(/\/+$/, '');
facts = { ...facts, SITE_URL: siteUrl, YEAR: String(new Date().getFullYear()) };

const page = path.join(out, 'index.html');
let html = readFileSync(page, 'utf8');
for (const [key, value] of Object.entries(facts)) html = html.replaceAll(`{{${key}}}`, value);
writeFileSync(page, html);

// The chat page gets the same share tags, so an invite link (/app/#/s/CODE) shows a preview too.
// (public/index.html stays free of them: the Wi-Fi hosts that serve it have no public address.)
if (siteUrl) {
  const appPage = path.join(out, 'app/index.html');
  const tags = [
    ['og:site_name', 'Frequency'], ['og:type', 'website'], ['og:url', `${siteUrl}/app/`], ['og:title', 'Join the chat on Frequency'],
    ['og:description', 'Open the chat in your browser. No account, nothing to install.'], ['og:image', `${siteUrl}/og.png`],
    ['og:image:width', '1200'], ['og:image:height', '630'], ['og:image:alt', 'Frequency: chat that works offline too.'],
  ].map(([k, v]) => `  <meta property="${k}" content="${v}">`).join('\n');
  const twitter = `  <meta name="twitter:card" content="summary_large_image">\n  <meta name="twitter:image" content="${siteUrl}/og.png">`;
  writeFileSync(appPage, readFileSync(appPage, 'utf8').replace('</head>', `${tags}\n${twitter}\n</head>`));
}
console.log(`Built ${path.relative(process.cwd(), out) || out}${facts.APK_SHA ? ` (APK ${facts.APK_SIZE}, v${facts.APK_VERSION})` : ''}`);
