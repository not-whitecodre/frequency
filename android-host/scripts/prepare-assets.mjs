// Copies the shared chat client and the bundled chat engine into the Android app.
// Run before every build (npm run sync does it), so the phone always serves the
// same client and logic as the Node server.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const assets = path.resolve(here, '..', 'android', 'app', 'src', 'main', 'assets');

rmSync(path.join(assets, 'chat'), { recursive: true, force: true });
mkdirSync(assets, { recursive: true });
cpSync(path.join(repo, 'public'), path.join(assets, 'chat'), { recursive: true });
execFileSync(process.execPath, [path.join(repo, 'scripts', 'build-engine.mjs'), path.join(assets, 'engine.js')], { cwd: repo, stdio: 'inherit' });
console.log('Copied chat client and engine into Android assets.');
