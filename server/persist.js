import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Saves a Hub's state to one JSON file, shortly after it changes, and loads it back
// at startup. Writes are atomic (temp file + rename), so a crash or power loss
// mid-write can never leave a half-written state file.

export function loadState(hub, file) {
  if (!file || !existsSync(file)) return 0;
  try {
    return hub.restore(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    // Keep the unreadable file for inspection instead of silently overwriting it.
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {
      /* ignore */
    }
    console.error(`Could not read ${file} (${e.message}). Starting empty; the old file was kept.`);
    return 0;
  }
}

export function createPersister(hub, file, { delayMs = 1500 } = {}) {
  if (!file) return { touch() {}, flush() {} };
  mkdirSync(path.dirname(file), { recursive: true });
  let timer = null;

  function flush() {
    clearTimeout(timer);
    timer = null;
    const snapshot = hub.takeSnapshot();
    if (!snapshot) return;
    const tmp = `${file}.tmp`;
    try {
      // The file holds PINs and device IDs, so keep it private to this user.
      writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) {
      hub.dirty = true; // try again on the next change
      console.error(`Could not save state: ${e.message}`);
    }
  }

  return {
    // Call after anything that might have changed the hub.
    touch() {
      if (hub.dirty && !timer) {
        timer = setTimeout(flush, delayMs);
        timer.unref?.();
      }
    },
    flush,
  };
}
