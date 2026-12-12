import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { git, ignoredPaths, TOOL_CACHES, worktrees } from './lazarus.js';
import { walk } from './files.js';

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
const apfsIds = `
    my $attrs = pack("SSLLLLL", 5, 0, 0x80000000, 0, 0, 0, 0x100);
    local $/ = "\\0";
    while (my $path = <STDIN>) {
      chomp $path;
      my $buf = " " x 64;
      my $ok = syscall(220, $path, $attrs, $buf, 64, 0x21) == 0;
      my ($mask, $id) = unpack("x20LQ", $buf);
      print (($ok && ($mask & 0x100) && $id ? $id : ""), "\\n");
    }`;

// FS_IOC_FIEMAP returns 56-byte extents after a 32-byte header. Only compare plain shared extents.
const linuxExtents = `
  use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK);
  sub ranges {
    sysopen(my $fh, shift, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or return '?';
    my $size = (stat $fh)[7];
    return '?' unless defined $size;
    my $buf = pack('QQLLLL', 0, -1, 0, 0, 64, 0) . ("\\0" x (56 * 64));
    ioctl($fh, 0xc020660b, $buf) or return '?';
    my $count = unpack('x20L', $buf);
    my @ranges;
    for my $i (0 .. $count - 1) {
      my ($logical, $physical, $length, $flags) = unpack('QQQx16L', substr($buf, 32 + 56 * $i, 56));
      return '?' if $flags & ~0x2001;
      return '?' if $i == $count - 1 && !($flags & 1) && $logical + $length < $size;
      next unless ($flags & 0x2000) && $logical < $size;
      return '?' unless $physical && $physical + $length <= 9007199254740991;
      $length = $size - $logical if $logical + $length > $size;
      push @ranges, "$physical:$length";
    }
    return @ranges ? join(',', @ranges) : '-';
  }
  local $/ = "\\0";
  while (my $path = <STDIN>) { chomp $path; print ranges($path), "\\n"; }`;

function sharingInfo(files) {
  const script = process.platform === 'linux' ? linuxExtents : apfsIds;
  const result = spawnSync('/usr/bin/perl', ['-e', script], {
    input: files.map(({ path }) => path + '\0').join(''),
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) return [];
  const lines = result.stdout.split('\n');
  return lines.length === files.length + 1 ? lines : [];
}

// Extent boundaries can differ after a partial write. Merge byte ranges per device.
function mergeRanges(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  let repeated = 0;
  let n = 0;
  for (const range of ranges) {
    const last = ranges[n - 1];
    if (last && range[0] <= last[1]) {
      repeated += Math.min(last[1], range[1]) - range[0];
      last[1] = Math.max(last[1], range[1]);
    } else {
      ranges[n++] = range;
    }
  }
  ranges.length = n;
  return repeated;
}

export function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export function usage(cwd, log) {
  const seen = new Set();
  const ranges = new Map();
  const linux = process.platform === 'linux';
  let unknown = 0;
  let total = 0;
  let shared = 0;
  let checked = 0;
  for (const { path: root } of worktrees(cwd)) {
    log(root);
    for (const dir of folders(root, false)) {
      if (!existsSync(dir) || realpathSync(dir) !== dir) continue;
      let bytes = 0;
      let repeated = 0;
      const priorUnknown = unknown;
      const batch = [];
      function count() {
        const ids = sharingInfo(batch);
        for (const [i, { stat }] of batch.entries()) {
          const id = ids[i];
          const key = `${stat.dev}:${!linux && id ? 'clone:' + id : 'inode:' + stat.ino}`;
          bytes += stat.size;
          if (seen.has(key)) {
            repeated += stat.size;
            continue;
          }
          seen.add(key);
          if (!id || id === '?') {
            unknown++;
            continue;
          }
          checked++;
          if (!linux || id === '-') continue;
          if (!ranges.has(stat.dev)) ranges.set(stat.dev, []);
          for (const pair of id.split(',')) {
            const [start, length] = pair.split(':').map(Number);
            ranges.get(stat.dev).push([start, start + length]);
          }
        }
        batch.length = 0;
      }
      for (const file of walk(dir)) {
        if (!file.stat.isFile() || !file.stat.size) continue;
        batch.push(file);
        if (batch.length === 4096) count();
      }
      if (batch.length) count();
      for (const list of ranges.values()) repeated += mergeRanges(list);
      const known = unknown === priorUnknown || repeated > 0;
      const counted = known ? `${size(repeated)} already counted` : 'sharing unknown';
      log(`  ${dir.slice(root.length + 1)}  ${size(bytes)} logical, ${counted}`);
      total += bytes;
      shared += repeated;
    }
  }
  const method = linux ? 'Linux FIEMAP' : 'APFS clone IDs';
  if (shared || !unknown) log(`Of ${size(total)} in files, ${size(shared)} is confirmed shared with files counted earlier.`);
  if (unknown) log(`Physical sharing unknown for ${unknown} ${unknown === 1 ? 'file' : 'files'}. The shared total is a lower bound.`);
  log(`Estimated distinct data is ${unknown ? 'at most ' : ''}${size(total - shared)} using ${checked ? method + ' and hard links' : 'hard links only'}.`);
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
