import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Tiny JSON file store for sign-in state (client id, access token).
 *
 * Reads once at startup so a corrupt file fails loudly instead of being
 * silently overwritten, and writes atomically (tmp + rename) so a crash
 * mid-write can never leave the file half-written.
 */
export function createStore(file) {
  mkdirSync(path.dirname(file), { recursive: true });

  let data = {};
  if (existsSync(file)) {
    data = JSON.parse(readFileSync(file, 'utf8'));
  }

  return {
    get() {
      return data;
    },
    set(patch) {
      data = { ...data, ...patch };
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
      return data;
    },
  };
}
