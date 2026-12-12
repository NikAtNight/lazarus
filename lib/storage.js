import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { git, ignoredPaths, TOOL_CACHES, worktrees } from './lazarus.js';
import { identity } from './history.js';

const RETENTION = 14 * 24 * 60 * 60 * 1000;

function* folders(root, cachesOnly) {
  for (const entry of ignoredPaths(root)) {
    if (!entry.endsWith('/')) continue;
    const path = join(root, entry.slice(0, -1));
    const name = basename(path);
    if (name === 'node_modules') {
      if (cachesOnly) {
        for (const cache of TOOL_CACHES) yield join(path, cache);
      } else yield path;
    } else if (name === '.turbo' || name === '.next') {
      yield join(path, 'cache');
    } else if (!cachesOnly) {
      const parent = dirname(path);
      if (name === 'target' && existsSync(join(parent, 'Cargo.toml'))) yield path;
      if (name === '.build' && existsSync(join(parent, 'Package.swift'))) yield path;
      if (name === 'DerivedData') yield path;
    }
  }
}

// getattrlist(2) with ATTR_CMNEXT_CLONEID identifies files sharing an entire APFS data stream.
function cloneIds(files) {
  if (process.platform !== 'darwin') return [];
  const script = `
    my $attrs = pack("SSLLLLL", 5, 0, 0x80000000, 0, 0, 0, 0x100);
    local $/ = "\\0";
    while (my $path = <STDIN>) {
      chomp $path;
      my $buf = " " x 64;
      my $ok = syscall(220, $path, $attrs, $buf, 64, 0x21) == 0;
      my ($mask, $id) = unpack("x20LQ", $buf);
      print (($ok && ($mask & 0x100) && $id ? $id : ""), "\\n");
    }`;
  const result = spawnSync('/usr/bin/perl', ['-e', script], {
    input: files.map(({ path }) => path + '\0').join(''),
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.split('\n') : [];
}

function* walk(path) {
  const stat = lstatSync(path);
  yield { path, stat };
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) yield* walk(join(path, name));
  }
}

export function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

// Size only the main checkout, once per report. Never follow paths supplied by the journal.
export function dependencySizes(main, runs) {
  const wanted = new Set(runs.flatMap((run) => run.folders));
  const sizes = new Map();
  if (!wanted.size) return sizes;
  for (const entry of ignoredPaths(main, ':(glob)**/node_modules')) {
    if (!entry.endsWith('/node_modules/') && entry !== 'node_modules/') continue;
    const root = join(main, entry.slice(0, -1));
    const id = identity(root);
    if (!id || !wanted.has(id)) continue;
    let bytes = 0;
    const links = new Set();
    for (const name of readdirSync(root)) {
      if (TOOL_CACHES.includes(name)) continue;
      for (const { stat } of walk(join(root, name))) {
        if (!stat.isFile()) continue;
        if (stat.nlink > 1) {
          const key = `${stat.dev}:${stat.ino}`;
          if (links.has(key)) continue;
          links.add(key);
        }
        bytes += stat.size;
      }
    }
    sizes.set(id, bytes);
  }
  return sizes;
}

export function usage(cwd, log) {
  const seen = new Set();
  let total = 0;
  let shared = 0;
  let checked = 0;
  for (const { path: root } of worktrees(cwd)) {
    log(root);
    for (const dir of folders(root, false)) {
      if (!existsSync(dir) || realpathSync(dir) !== dir) continue;
      let bytes = 0;
      let repeated = 0;
      const batch = [];
      function count() {
        const ids = cloneIds(batch);
        for (const [i, { stat }] of batch.entries()) {
          if (ids[i]) checked++;
          const key = `${stat.dev}:${ids[i] ? 'clone:' + ids[i] : 'inode:' + stat.ino}`;
          bytes += stat.size;
          if (seen.has(key)) repeated += stat.size;
          else seen.add(key);
        }
        batch.length = 0;
      }
      for (const file of walk(dir)) {
        if (!file.stat.isFile() || !file.stat.size) continue;
        batch.push(file);
        if (batch.length === 4096) count();
      }
      if (batch.length) count();
      log(`  ${dir.slice(root.length + 1)}  ${size(bytes)} logical, ${size(repeated)} already counted`);
      total += bytes;
      shared += repeated;
    }
  }
  log(`Of ${size(total)} in files, ${size(shared)} is shared with files counted earlier.`);
  log(`Estimated distinct data is ${size(total - shared)} using ${checked ? 'APFS clone IDs and hard links' : 'hard links only'}.`);
  log('Actual disk usage varies with metadata, compression and partially shared files.');
}

function oldCache(dir, cutoff) {
  const top = lstatSync(dir, { throwIfNoEntry: false });
  if (!top?.isDirectory() || realpathSync(dir) !== dir) return false;
  for (const { path, stat } of walk(dir)) {
    if (stat.dev !== top.dev || stat.mtimeMs >= cutoff || /^\.env($|\.)|^\.git$/.test(basename(path))) return false;
    if (!stat.isDirectory() && (!stat.isFile() || stat.atimeMs >= cutoff)) return false;
  }
  return true;
}

export function gc(cwd, apply, log) {
  const cutoff = Date.now() - RETENTION;
  const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  let count = 0;
  for (const { path: root, locked } of worktrees(cwd)) {
    if (locked || realpathSync(root) !== root ||
        git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
        git(root, 'rev-parse', '--show-toplevel') !== root ||
        git(root, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal')) {
      log(`skip    ${root} (locked, changed or moved)`);
      continue;
    }
    const runs = join(git(root, 'rev-parse', '--absolute-git-dir'), 'lazarus-run');
    if (existsSync(runs) && readdirSync(runs).length) {
      log(`skip    ${root} (lazarus run)`);
      continue;
    }
    for (const dir of folders(root, true)) {
      if (git(root, '--literal-pathspecs', 'ls-files', '--cached', '--', dir)) continue;
      if (!oldCache(dir, cutoff)) continue;
      if (apply) rmSync(dir, { recursive: true });
      log(`${apply ? 'removed' : 'would remove'}  ${dir}`);
      count++;
    }
  }
  log(`${count} cache ${count === 1 ? 'directory' : 'directories'} older than 14 days.${apply ? '' : ' Preview only. Run lazarus gc --apply to remove them.'}`);
}
