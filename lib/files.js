import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function* walk(path) {
  const stat = lstatSync(path);
  yield { path, stat };
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) yield* walk(join(path, name));
  }
}

// The destination already excludes tool caches. Measure before shims or later edits change its size.
export function dependencyBytes(root) {
  let bytes = 0;
  const links = new Set();
  try {
    for (const { stat } of walk(root)) {
      if (!stat.isFile()) continue;
      if (stat.nlink > 1) {
        const key = `${stat.dev}:${stat.ino}`;
        if (links.has(key)) continue;
        links.add(key);
      }
      bytes += stat.size;
    }
    return bytes;
  } catch {
    return null;
  }
}
