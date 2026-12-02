import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The hosted site is assembled by scripts/build-site.mjs: landing page at /, the chat at /app/.
test('the site build puts the landing page at / and the chat at /app/', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'site-'));
  try {
    execFileSync('node', ['scripts/build-site.mjs', out, '--skip-apk'], { stdio: 'pipe' });
    const landing = readFileSync(path.join(out, 'index.html'), 'utf8');
    const chat = readFileSync(path.join(out, 'app/index.html'), 'utf8');
    assert.match(landing, /Chat that works when the internet doesn’t/);
    assert.match(landing, /href="\/frequency\.apk"/);
    assert.match(landing, /href="\/app\/"/);
    assert.doesNotMatch(landing, /\{\{[A-Z_]+\}\}/, 'no unfilled placeholders');
    assert.match(chat, /<title>Frequency<\/title>/);
    assert.match(chat, /src="\/js\/app\.js"/);
    for (const f of ['landing.css', 'app.css', 'js/app.js', 'js/config.js', 'fonts/bricolage-grotesque-latin.woff2', 'icon.svg', 'manifest.webmanifest']) {
      assert.ok(existsSync(path.join(out, f)), `${f} is in the site`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the landing page never mentions the idea it came from', () => {
  const landing = readFileSync('cloudflare/landing/index.html', 'utf8').toLowerCase();
  for (const word of ['church', 'sound team', 'mixer', 'behringer']) assert.ok(!landing.includes(word), word);
});
