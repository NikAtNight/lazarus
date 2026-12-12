import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { availableParallelism } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { identity, trackSetup } from './history.js';
import { dependencyBytes } from './files.js';

// Lockfile, package manager, install arguments. First match in the worktree wins.
const INSTALLERS = [
  ['pnpm-lock.yaml', 'pnpm', ['install', '--prefer-offline']],
  ['yarn.lock', 'yarn', ['install']],
  ['bun.lock', 'bun', ['install']],
  ['bun.lockb', 'bun', ['install']],
  ['package-lock.json', 'npm', ['install', '--prefer-offline', '--no-audit', '--no-fund']],
];

// Each worktree owns PORTS_PER_SLOT ports starting at base + slot * PORTS_PER_SLOT.
const DEFAULT_PORT_BASE = 3000;
const PORTS_PER_SLOT = 10;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const CP_CHUNK_LIMIT = 200;
const CP_SPLIT_THRESHOLD = 16;
const ASYNC_DELETE_THRESHOLD = 20;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// git can fail reading a worktree that another process is still creating
// ("failed to read .git/worktrees/x/commondir"). A moment later the read succeeds.
export function git(cwd, ...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trimEnd();
    } catch (error) {
      if (attempt === 5 || !/failed to read .*commondir/.test(error.stderr ?? '')) throw error;
      sleep(50);
    }
  }
}

// Resolve the shared .git dir, this checkout's own git dir, its root, and the main
// checkout in a single git call.
export function repoInfo(cwd) {
  const [shared, gitDir, topLevel] = git(
    cwd,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
    '--absolute-git-dir',
    '--show-toplevel',
  ).split('\n');
  if (basename(shared) !== '.git') {
    throw new Error(`${shared} is not inside a checkout, so there is no main checkout to clone from.`);
  }
  return { shared, gitDir, topLevel, main: dirname(shared) };
}

// Resolve the git dir of a known worktree root without spawning git.
export function gitDirOf(worktreePath) {
  const dotGit = join(worktreePath, '.git');
  try {
    if (lstatSync(dotGit).isDirectory()) return dotGit;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    return match ? resolve(worktreePath, match[1].trim()) : null;
  } catch {
    return null;
  }
}

// macOS can clone a file or a whole folder in one clonefileat(2) call. Node has no
// binding for it, and Perl ships with every Mac. Syscall 462 is clonefileat; -2 is AT_FDCWD;
// 1 is CLONE_NOFOLLOW so symlinks are cloned as symlinks rather than dereferenced.
// Pairs are passed NUL-delimited on stdin to avoid ARG_MAX limits across large batches.
// True only when every pair cloned.
function clonefiles(pairs) {
  if (pairs.length === 0) return true;
  const script =
    '$/ = "\\0"; my $failed = 0; while (defined(my $from = <STDIN>)) { chomp $from; my $to = <STDIN>; last unless defined $to; chomp $to; $failed++ if syscall(462, -2, $from, -2, $to, 1) != 0 } exit($failed ? 1 : 0)';
  const input = `${pairs.flat().join('\0')}\0`;
  return spawnSync('/usr/bin/perl', ['-e', script], { input, stdio: ['pipe', 'ignore', 'ignore'] }).status === 0;
}

// Whether the disk can clone files from the main checkout into the worktree. It can't on
// ext4, or when the two sit on different volumes. Tried on one small file.
function canCloneBetween(source, dest) {
  try {
    if (statSync(source).dev !== statSync(dest).dev) return false;
  } catch {
    return false;
  }
  const from = join(source, '.git', 'HEAD');
  const probe = mkdtempSync(join(dest, '.lazarus-probe-'));
  const to = join(probe, 'HEAD');
  try {
    if (process.platform === 'darwin') return clonefiles([[from, to]]);
    copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

// How a worktree gets a node_modules folder:
//   clone     copy-on-write, when the disk supports it
//   install   skip the copy and let pnpm or bun install, since both link files from
//             their own store and that costs less disk than a full copy
//   hardlink  share every file with the main checkout by hard link (lazarus.json opt-in)
//   copy      a full copy
export function dependencyMode({ cloneable, manager, install, hardlink }) {
  if (cloneable) return 'clone';
  if (install && (manager === 'pnpm' || manager === 'bun')) return 'install';
  return hardlink ? 'hardlink' : 'copy';
}

// Tool caches in node_modules bake in the main checkout's absolute paths, and they rebuild
// on first use. A webpack cache can hold hundreds of thousands of files, so they are never
// copied at all.
export const TOOL_CACHES = ['.cache', '.vite'];

function cpArgsFor(mode) {
  return {
    clone: process.platform === 'darwin' ? ['-cRP'] : ['-RP', '--reflink=always'],
    // -P: with -l, GNU cp would follow symlinks and link their targets instead.
    hardlink: ['-RPl'],
    copy: ['-RP'],
  }[mode];
}

// Drain cp before removing the stage. A rejected mount can produce one diagnostic per file.
const CP_POOL_SCRIPT = `
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { readFileSync } = require('node:fs');
const { concurrency, tasks } = JSON.parse(readFileSync(0, 'utf8'));
const unsupported = /^cp: failed to clone .*: (Invalid cross-device link|Operation not supported|Inappropriate ioctl for device)$/;
let next = 0;
let failure;
let refusal;
function worker() {
  if (next >= tasks.length) return;
  const task = tasks[next++];
  const cp = spawn('cp', [...task.args, ...task.sources, task.target], { stdio: ['ignore', 'ignore', 'pipe'] });
  let error;
  let rejected;
  createInterface({ input: cp.stderr }).on('line', (line) => {
    if (unsupported.test(line)) rejected ??= line;
    else if (line) error ??= line;
  });
  cp.on('error', (err) => { error = err.message; });
  cp.on('close', (code) => {
    if (code === 0) return worker();
    next = tasks.length;
    if (error || !rejected) failure ??= error || 'cp failed with status ' + code;
    else refusal ??= rejected;
  });
}
for (let i = 0; i < concurrency; i++) worker();
process.once('beforeExit', () => {
  if (failure || refusal) {
    process.stderr.write((failure || refusal) + '\\n');
    process.exitCode = failure ? 1 : 2;
  }
});
`;

function runCpTasks(tasks) {
  if (tasks.length === 0) return;
  if (tasks.length === 1 && !tasks[0].args.includes('--reflink=always')) {
    const [task] = tasks;
    execFileSync('cp', [...task.args, ...task.sources, task.target], { stdio: ['ignore', 'ignore', 'pipe'] });
    return;
  }
  const concurrency = Math.min(availableParallelism(), 8, tasks.length);
  const result = spawnSync(process.execPath, ['-e', CP_POOL_SCRIPT], {
    // GNU cp has no separate exit code for a rejected reflink. Match its C diagnostics.
    env: { ...process.env, LC_ALL: 'C' },
    input: JSON.stringify({ concurrency, tasks }),
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error((result.stderr || '').trim() || `cp failed with status ${result.status}`);
    if (result.status === 2) error.code = 'LAZARUS_REFLINK_UNAVAILABLE';
    throw error;
  }
}

function chunkIntoTasks(args, sources, target) {
  const workers = Math.min(availableParallelism(), 8);
  const chunkSize = Math.min(CP_CHUNK_LIMIT, Math.max(1, Math.ceil(sources.length / workers)));
  const tasks = [];
  for (let i = 0; i < sources.length; i += chunkSize) {
    tasks.push({ args, sources: sources.slice(i, i + chunkSize), target });
  }
  return tasks;
}

function lexists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function readConfigFrom(main) {
  const file = join(main, 'lazarus.json');
  const config = { port: DEFAULT_PORT_BASE, dev: null, clone: [], hardlink: false };
  if (!existsSync(file)) return config;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }
  const checks = {
    port: (value) => Number.isInteger(value) && value > 0 && value < 65536,
    dev: (value) => typeof value === 'string' && value.trim() !== '',
    clone: (value) =>
      Array.isArray(value) &&
      value.every((path) => typeof path === 'string' && path !== '' && !isAbsolute(path) && !path.split('/').includes('..')),
    hardlink: (value) => typeof value === 'boolean',
  };
  for (const [key, value] of Object.entries(parsed)) {
    if (!checks[key]) throw new Error(`${file} has an unknown key "${key}". Known keys: port, dev, clone, hardlink.`);
    if (!checks[key](value)) throw new Error(`${file} has an invalid "${key}".`);
    config[key] = value;
  }
  return config;
}

// The repo's settings, from lazarus.json in the main checkout. One file for every
// worktree, so they all agree on the port base, and edits apply without a commit.
//   port:  first port of the main checkout's block (default 3000)
//   dev:   shell command that `lazarus dev` runs, with @port placeholders
//   clone: extra ignored paths to clone into each worktree, such as a data folder
//   hardlink: on a disk that can't clone, hard-link node_modules instead of copying it
export function readConfig(cwd) {
  return readConfigFrom(repoInfo(cwd).main);
}

export function ignoredPaths(source, ...patterns) {
  return git(source, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', ...patterns)
    .split('\0').filter(Boolean);
}

// Limit setup to dependencies and environment files even in repos with large ignored builds.
function sharedPaths(source, extra) {
  const found = ignoredPaths(source, ':(glob)**/node_modules', ':(glob)**/.env', ':(glob)**/.env.*')
    .filter((entry) =>
      entry.endsWith('/')
        ? basename(entry) === 'node_modules'
        : /^\.env(\..+)?$/.test(basename(entry)),
    )
    .map((entry) => entry.replace(/\/$/, ''));
  const wanted = extra.map((path) => path.replace(/\/+$/, '')).filter((path) => existsSync(join(source, path)));
  return [...new Set([...found, ...wanted])];
}

// Find every .bin directory inside a node_modules tree without walking package source trees.
// Checks direct <nm>/.bin, pnpm's virtual store (.pnpm/node_modules/.bin and
// .pnpm/<pkg>/node_modules/.bin), and nested node_modules inside packages and @scopes.
function findBinDirs(nodeModules) {
  const dirs = [];
  const directory = (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  const visit = (nm) => {
    let entries;
    try {
      entries = readdirSync(nm, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.bin') {
        dirs.push(join(nm, '.bin'));
      } else if (entry.name === '.pnpm') {
        const pnpmDir = join(nm, '.pnpm');
        let storeEntries;
        try {
          storeEntries = readdirSync(pnpmDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const se of storeEntries) {
          if (!se.isDirectory()) continue;
          const store = join(pnpmDir, se.name);
          const nested = se.name === 'node_modules' ? store : join(store, 'node_modules');
          if (directory(nested) && directory(join(nested, '.bin'))) dirs.push(join(nested, '.bin'));
        }
      } else if (entry.name.startsWith('@')) {
        const scopeDir = join(nm, entry.name);
        let scopedEntries;
        try {
          scopedEntries = readdirSync(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const se of scopedEntries) {
          if (!se.isDirectory()) continue;
          const nested = join(scopeDir, se.name, 'node_modules');
          if (directory(nested)) visit(nested);
        }
      } else if (!entry.name.startsWith('.')) {
        const nested = join(nm, entry.name, 'node_modules');
        if (directory(nested)) visit(nested);
      }
    }
  };
  if (directory(nodeModules)) visit(nodeModules);
  return dirs;
}

// pnpm's .bin shims are scripts with the checkout's absolute path in NODE_PATH.
// Point the cloned ones at the worktree. npm's .bin entries are symlinks; skip them.
function retargetBinShims(nodeModules, source, dest, { hardlinked = false } = {}) {
  const needle = `${source}/`;
  const replacement = `${dest}/`;
  let count = 0;
  for (const dir of findBinDirs(nodeModules)) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = join(dir, entry.name);
      const text = readFileSync(file, 'utf8');
      if (!text.includes(needle)) continue;
      const updated = text.replaceAll(needle, replacement);
      if (hardlinked) {
        // Replace the file rather than write into it: it is a hard link to main's copy.
        const { mode } = lstatSync(file);
        rmSync(file);
        writeFileSync(file, updated, { mode });
      } else {
        try {
          writeFileSync(file, updated);
        } catch (error) {
          if (error.code !== 'EACCES') throw error;
          const { mode } = lstatSync(file);
          rmSync(file);
          writeFileSync(file, updated, { mode });
        }
      }
      count++;
    }
  }
  return count;
}

// Run `fn` while holding a lock directory in the shared git dir, so lazarus commands
// running at the same moment take turns.
function withRepoLock(shared, fn) {
  const lock = join(shared, 'lazarus.lock');
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${lock}. Delete it if no lazarus command is running.`);
      }
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    rmdirSync(lock);
  }
}

function readSlotIfPresent(file) {
  try {
    const value = Number.parseInt(readFileSync(file, 'utf8'), 10);
    return Number.isNaN(value) ? null : value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// The slot a checkout already has, or null. Never assigns one.
function savedSlotFor(gitDir, shared) {
  if (!gitDir) return null;
  if (gitDir === shared) return 0;
  return readSlotIfPresent(join(gitDir, 'lazarus-slot'));
}

// The worktree's slot number. The main checkout is slot 0. A linked worktree gets the
// lowest free number the first time it asks, kept in its own git dir, so git frees it
// when the worktree is removed. Once written, the slot file never changes, so reads
// bypass the lock and writes use atomic rename.
function slotFor(gitDir, shared) {
  if (gitDir === shared) return 0;
  const file = join(gitDir, 'lazarus-slot');
  const existing = readSlotIfPresent(file);
  if (existing !== null) return existing;
  return withRepoLock(shared, () => {
    const again = readSlotIfPresent(file);
    if (again !== null) return again;
    const worktreesDir = join(shared, 'worktrees');
    const taken = new Set(
      readdirSync(worktreesDir)
        .map((name) => readSlotIfPresent(join(worktreesDir, name, 'lazarus-slot')))
        .filter((value) => value !== null),
    );
    let next = 1;
    while (taken.has(next)) next++;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${next}\n`);
    renameSync(tmp, file);
    return next;
  });
}

export function slot(cwd) {
  const { gitDir, shared } = repoInfo(cwd);
  return slotFor(gitDir, shared);
}

// The first port this worktree owns. Set the base for a repo with "port" in lazarus.json.
export function port(cwd) {
  const { main, gitDir, shared } = repoInfo(cwd);
  return readConfigFrom(main).port + slotFor(gitDir, shared) * PORTS_PER_SLOT;
}

// @port, not a {port} style placeholder: zsh treats {name} before a > redirection as a
// request for a new file descriptor, and drops the word.
const PLACEHOLDER = /@port(?:\+(\d))?(?![\w+])/g;

// Replace @port and @port+N in each argument.
export function fillPorts(args, first) {
  return args.map((arg) =>
    arg.replace(PLACEHOLDER, (_, offset) => String(first + Number(offset ?? 0))),
  );
}

// Whether the command may listen on the first port: it names @port, or no placeholder
// and relies on PORT. A @port+N can be a port it only connects to, so it isn't checked.
function mayListenOnFirst(args) {
  const offsets = args.flatMap((arg) => [...arg.matchAll(PLACEHOLDER)].map((m) => m[1]));
  return offsets.length === 0 || offsets.includes(undefined);
}

function isListening(portNumber) {
  return new Promise((done) => {
    const hosts = ['127.0.0.1', '::1'];
    let remaining = hosts.length;
    let settled = false;
    const sockets = [];
    const finish = (open) => {
      if (settled) return;
      settled = true;
      for (const s of sockets) s.destroy();
      done(open);
    };
    for (const host of hosts) {
      const socket = connect({ port: portNumber, host, timeout: 300 });
      sockets.push(socket);
      let closed = false;
      const onClosed = () => {
        if (closed) return;
        closed = true;
        socket.destroy();
        if (--remaining === 0) finish(false);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', onClosed);
      socket.once('timeout', onClosed);
    }
  });
}

// Run a command with this worktree's port in PORT and in any @port placeholders.
// Fails before starting when something already listens on the first port and the
// command may listen there, instead of letting the server drift to whatever port is
// free. With `shell`, the command is one string for the shell. Resolves with the
// command's exit code.
async function runWithInfo(info, config, cwd, command, { shell = false, log = () => {} } = {}) {
  if (command.length === 0) throw new Error('Give a command to run, for example: lazarus run -- pnpm dev');
  const slotNumber = slotFor(info.gitDir, info.shared);
  const first = config.port + slotNumber * PORTS_PER_SLOT;
  if (mayListenOnFirst(command) && (await isListening(first))) {
    throw new Error(`Port ${first} already has a server. Is this worktree's server already running?`);
  }
  const [program, ...args] = fillPorts(command, first);
  log(`port    ${first} (slot ${slotNumber})`);
  // Detach into its own process group when non-interactive so forwarding a signal stops
  // shell wrappers and their child servers without interfering with TTY job control.
  const detached = !process.stdin.isTTY;
  const child = spawn(program, args, {
    cwd,
    shell,
    detached,
    stdio: 'inherit',
    env: { ...process.env, PORT: String(first), LAZARUS_PORT: String(first), LAZARUS_SLOT: String(slotNumber) },
  });
  const forward = (signal) => {
    if (!child.pid) return;
    try {
      if (detached) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const fn = () => forward(signal);
    process.on(signal, fn);
    return [signal, fn];
  });
  // Recorded so `lazarus rm` can stop this command before it removes the worktree.
  const record = join(info.gitDir, 'lazarus-run', String(process.pid));
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, '');
  try {
    return await new Promise((done, fail) => {
      child.once('error', fail);
      child.once('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
    });
  } finally {
    for (const [signal, fn] of handlers) process.off(signal, fn);
    rmSync(record, { force: true });
  }
}

export async function run(cwd, command, options = {}) {
  const info = repoInfo(cwd);
  return runWithInfo(info, readConfigFrom(info.main), cwd, command, options);
}

// Run the repo's dev command from lazarus.json.
export function dev(cwd, options) {
  const info = repoInfo(cwd);
  const config = readConfigFrom(info.main);
  if (!config.dev) {
    throw new Error('No dev command. Add one to lazarus.json in the main checkout: { "dev": "pnpm dev --port @port" }');
  }
  return runWithInfo(info, config, cwd, [config.dev], { ...options, shell: true });
}

// Every checkout of the repo that exists on disk, main first.
export function worktrees(cwd) {
  return git(cwd, 'worktree', 'list', '--porcelain')
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n');
      const value = (key) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
      const locked = lines.some((line) => line === 'locked' || line.startsWith('locked '));
      return { path: value('worktree'), branch: value('branch')?.replace('refs/heads/', '') ?? null, locked };
    })
    .filter((tree) => tree.path && existsSync(tree.path));
}

// Each checkout with its branch, first port, and whether a server answers there.
// `port` is null for a worktree lazarus has not given a slot yet.
export async function list(cwd) {
  const { main, shared, topLevel: here } = repoInfo(cwd);
  const { port: base } = readConfigFrom(main);
  return Promise.all(
    worktrees(cwd).map(async ({ path, branch }) => {
      const saved = savedSlotFor(gitDirOf(path), shared);
      const first = saved === null ? null : base + saved * PORTS_PER_SLOT;
      return { path, branch, port: first, up: first !== null && (await isListening(first)), current: path === here };
    }),
  );
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Stop every `lazarus run` still going in a checkout. Each one passes the signal to its command.
async function stopRuns(gitDir, log) {
  if (!gitDir) return;
  const dir = join(gitDir, 'lazarus-run');
  if (!existsSync(dir)) return;
  const alive = readdirSync(dir)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0 && isAlive(pid));
  if (alive.length === 0) return;

  // A stale record can name a pid the system has since given to another program.
  const ps = spawnSync('ps', ['-p', alive.join(','), '-o', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '';
  const targets = [];
  for (const line of ps.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !match[2].includes('lazarus')) continue;
    const pid = Number(match[1]);
    log(`stop    process ${pid}`);
    try {
      process.kill(pid, 'SIGTERM');
      targets.push(pid);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  if (targets.length === 0) return;

  for (const deadline = Date.now() + 5000; ; ) {
    const still = targets.filter(isAlive);
    if (still.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`Process ${still[0]} did not stop within 5 seconds.`);
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

// Move a large ignored root node_modules aside with O(1) rename before `git worktree remove`
// so deletion does not block the caller. Restores it if `git worktree remove` refuses.
function detachLargeNodeModules(worktreePath, force) {
  const nm = join(worktreePath, 'node_modules');
  let entries;
  try {
    if (!lstatSync(nm).isDirectory()) return null;
    entries = readdirSync(nm);
  } catch {
    return null;
  }
  if (entries.length < ASYNC_DELETE_THRESHOLD && !entries.includes('.pnpm')) return null;
  if (!force && spawnSync('git', ['check-ignore', '-q', 'node_modules'], { cwd: worktreePath, stdio: 'ignore' }).status !== 0) {
    return null;
  }
  const trash = join(dirname(worktreePath), `.lazarus-trash-${basename(worktreePath)}-${process.pid}-${Date.now()}`);
  try {
    renameSync(nm, trash);
    return { nm, trash };
  } catch {
    return null;
  }
}

// Stop a worktree's servers, remove it, and delete its branch if it is merged.
// `name` is a branch or a path. `force` also discards uncommitted changes.
export async function remove(cwd, name, { force = false, log = () => {} } = {}) {
  const { main, shared } = repoInfo(cwd);
  const target = worktrees(cwd).find((tree) => tree.branch === name || tree.path === resolve(cwd, name));
  if (!target) throw new Error(`No worktree for "${name}". Run lazarus list to see them.`);
  if (target.path === main) throw new Error('That is the main checkout. lazarus rm only removes linked worktrees.');

  const targetGitDir = gitDirOf(target.path);
  await stopRuns(targetGitDir, log);
  const saved = savedSlotFor(targetGitDir, shared);
  const first = saved === null ? null : readConfigFrom(main).port + saved * PORTS_PER_SLOT;
  if (!force && first !== null && (await isListening(first))) {
    throw new Error(`Port ${first} still has a server that lazarus did not start. Stop it, or pass --force.`);
  }

  const detached = detachLargeNodeModules(target.path, force);
  try {
    git(main, 'worktree', 'remove', ...(force ? ['--force'] : []), target.path);
  } catch (error) {
    if (detached) {
      try {
        renameSync(detached.trash, detached.nm);
      } catch {}
    }
    throw error;
  }
  if (detached) {
    spawn('rm', ['-rf', detached.trash], { detached: true, stdio: 'ignore' }).unref();
  }
  log(`removed ${target.path}`);
  if (!target.branch) return;
  try {
    git(main, 'branch', '-d', target.branch);
    log(`deleted branch ${target.branch}`);
  } catch {
    log(`kept    branch ${target.branch} (not merged)`);
  }
}

const installerFor = (dest) => INSTALLERS.find(([lockfile]) => existsSync(join(dest, lockfile)));

const t3Action = {
  name: 'Lazarus',
  command: 'lazarus hydrate --t3',
  icon: 'configure',
  runOnWorktreeCreate: true,
  async: false,
};

const t3Report = {
  name: 'Lazarus report',
  command: 'lazarus status && lazarus history',
  icon: 'play',
  runOnWorktreeCreate: false,
};

function stack(root) {
  const [lock, manager] = installerFor(root) ?? [];
  const tools = [];
  if (manager) tools.push(manager);
  if (existsSync(join(root, 'Package.swift'))) tools.push('Swift');
  if (['Cargo.toml', 'src-tauri/Cargo.toml'].some((file) => existsSync(join(root, file)))) tools.push('Rust');
  if (readdirSync(root).some((name) => /\.(xcodeproj|xcworkspace)$/.test(name))) tools.push('Xcode');
  return { lock, tools };
}

export function init(cwd) {
  const root = git(cwd, 'rev-parse', '--show-toplevel');
  const { lock, tools } = stack(root);
  if (!lock) throw new Error('No supported root lockfile. T3 setup requires npm, pnpm, yarn or bun.');
  const file = join(root, 't3.json');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error('Expected a regular t3.json file.');
  const config = existing ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      ('scripts' in config && !Array.isArray(config.scripts))) {
    throw new Error('Invalid t3.json. Expected a project object with an optional scripts array.');
  }
  const scripts = (config.scripts ??= []);
  if (scripts.some((script) => typeof script?.command !== 'string' || typeof script.name !== 'string')) {
    throw new Error('Invalid t3.json. Every script needs a name and command.');
  }
  const previous = scripts.find((script) => script.runOnWorktreeCreate || script.name === t3Action.name);
  if (previous && (previous.command !== t3Action.command || !previous.runOnWorktreeCreate || previous.async !== false)) {
    throw new Error('Existing T3 setup or Lazarus action. Add "lazarus hydrate --t3" to it manually.');
  }
  const report = scripts.find((script) => script.name === t3Report.name);
  if (report && report.command !== t3Report.command) throw new Error('Existing Lazarus report action has a different command.');
  if (previous && report) return 'Lazarus is already configured in t3.json.';
  if (!previous) scripts.push(t3Action);
  if (scripts.length > 50) throw new Error('t3.json already has 50 actions.');
  const setupOnly = !report && scripts.length === 50;
  if (!report && !setupOnly) scripts.push(t3Report);
  if (previous && setupOnly) return 'Lazarus setup is already configured. No room for the report in t3.json.';
  const temp = mkdtempSync(join(root, '.lazarus-init-'));
  try {
    writeFileSync(join(temp, 't3.json'), JSON.stringify(config, null, 2) + '\n', { mode: existing?.mode });
    renameSync(join(temp, 't3.json'), file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  if (setupOnly) return 'Configured Lazarus setup in t3.json. No room for the report at the 50 action limit.';
  return `Configured t3.json for ${tools.join(' + ')}. Import the actions in T3 with lazarus on PATH.`;
}

// A matching root lock alone can hide a changed workspace manifest or nested lock.
function sameInputs(source, dest, lock) {
  const inputs = ['package.json', 'pnpm-workspace.yaml', 'bunfig.toml', '.yarnrc.yml', ...INSTALLERS.map(([name]) => name)];
  const files = (root) => git(root, 'ls-files', '-z', '--', ...inputs.map((name) => `:(glob)**/${name}`));
  const paths = files(source);
  if (source !== dest && paths !== files(dest)) return false;
  const tracked = paths.split('\0').filter(Boolean);
  return tracked.includes(lock) && tracked.includes('package.json') && tracked.every((path) => {
    const a = join(source, path);
    const b = join(dest, path);
    return [a, b].every((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file) &&
      (source === dest || readFileSync(a).equals(readFileSync(b)));
  });
}

export function doctor(cwd) {
  const { main: source, topLevel: dest } = repoInfo(cwd);
  const { tools, lock } = stack(dest);
  const folders = sharedPaths(source, []).filter((path) => basename(path) === 'node_modules');
  const lines = [`Stack: ${tools.join(' + ') || 'unknown'}`, `Main checkout: ${source}`,
    `Ignored dependency folders: ${folders.length}`];
  if (!lock) lines.push('No supported root lockfile. Run lazarus usage to inspect build output.');
  else if (!folders.length) lines.push('Install dependencies in the main checkout and ignore node_modules.');
  else if (!sameInputs(source, dest, lock)) lines.push('Dependency inputs differ or are untracked. Install in this worktree.');
  else if (!canCloneBetween(source, dest)) lines.push('No copy-on-write support here. T3 will skip cloning.');
  else lines.push('Copy-on-write available. Dependency inputs match.');
  if (lock) lines.push(existsSync(join(dest, 't3.json'))
    ? 'Check the setup action in t3.json and T3 project settings.'
    : 'No t3.json. Local T3 actions are configured separately.');
  return lines.join('\n');
}

// The install command the worktree needs, or null when the cloned node_modules
// already matches its lockfile.
export function installCommand(source, dest, hasModules = existsSync(join(dest, 'node_modules'))) {
  const installer = installerFor(dest);
  if (!installer) return null;
  const [lockfile, manager, args] = installer;
  const sourceLock = join(source, lockfile);
  const destLock = join(dest, lockfile);
  const upToDate =
    hasModules &&
    existsSync(sourceLock) &&
    statSync(sourceLock).size === statSync(destLock).size &&
    readFileSync(sourceLock).equals(readFileSync(destLock));
  return upToDate ? null : [manager, ...args];
}

function matchesT3Path(path, expected) {
  return !path || (existsSync(path) && realpathSync(path) === expected);
}

// Only Lazarus owns this namespace inside the linked checkout's private Git directory.
function stagingDir(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const match = /^lazarus-clone-([1-9]\d*)-[a-zA-Z0-9]{6}$/.exec(item.name);
    if (!match || !item.isDirectory()) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (error.code === 'ESRCH') rmSync(join(dir, item.name), { recursive: true, force: true });
    }
  }
  return mkdtempSync(join(dir, `lazarus-clone-${process.pid}-`));
}

// Fill the worktree containing `cwd` with clones of the main checkout's node_modules,
// .env files, and the config's extra paths, then install if its lockfile differs.
// `canClone` is replaceable so tests can act like a disk without copy-on-write.
function hydrateWithInfo(info, options, command) {
  const inT3 = process.env.T3CODE_WORKTREE_PATH && process.env.T3CODE_PROJECT_ROOT;
  const source = options.t3 ? (inT3 ? 'T3' : 'manual --t3') : command;
  const run = trackSetup(info, source, (run) => prepare(info, options, run));
  if (options.t3) options.log?.(`Lazarus  ${source}  ${run.result} in ${run.ms}ms`);
}

function prepare(info, { install = true, t3 = false, log = () => {}, canClone = canCloneBetween }, run) {
  const { main: source, topLevel: dest, gitDir, shared } = info;
  let skipped = 0;
  const skip = (reason, path, detail = reason) => {
    if (path && basename(path) === 'node_modules') skipped++;
    if (!path || basename(path) === 'node_modules') run.reason = reason;
    log(`skip    ${path ? path + ' (' + detail + ')' : reason}`);
  };
  if (source === dest) {
    if (t3) return skip('main checkout');
    throw new Error('This is the main checkout. Run hydrate inside a linked worktree.');
  }

  if (t3 && (!matchesT3Path(process.env.T3CODE_WORKTREE_PATH, dest) ||
             !matchesT3Path(process.env.T3CODE_PROJECT_ROOT, source))) {
    return skip('T3 paths do not match this checkout');
  }
  run.phase = 'reading lazarus.json';
  const config = readConfigFrom(source);
  run.phase = 'checking dependency inputs';
  const [lock, manager] = installerFor(dest) ?? [];
  if (t3 && (!lock || !sameInputs(source, dest, lock))) {
    return skip('dependency inputs differ or are missing. Install in this worktree.');
  }
  const cloneable = canClone(source, dest);
  if (t3 && !cloneable) return skip('no copy-on-write support. Install in this worktree.');
  const dependencies = dependencyMode({ cloneable, manager, install, hardlink: config.hardlink });
  const verbs = { clone: 'clone  ', hardlink: 'link   ', copy: 'copy   ' };

  const darwinCloneItems = [];
  const cpItems = [];

  const paths = sharedPaths(source, t3 ? [] : config.clone);
  if (t3 && !paths.some((path) => basename(path) === 'node_modules')) {
    return skip('no dependencies to clone. Install in the main checkout.');
  }
  run.phase = 'preparing dependency folders';
  for (const relPath of paths) {
    if (t3 && basename(relPath) !== 'node_modules') continue;
    const src = join(source, relPath);
    const target = join(dest, relPath);
    const isModules = basename(relPath) === 'node_modules';
    // Only node_modules is ever hard-linked. A linked .env or data file would change
    // in every worktree at once.
    const mode = isModules ? dependencies : cloneable ? 'clone' : 'copy';

    if (lexists(target)) {
      skip('already there', relPath);
    } else if (!existsSync(dirname(target))) {
      skip('parent folder missing', relPath, `this branch has no ${dirname(relPath)}`);
    } else if (realpathSync(dirname(target)) !== dirname(target)) {
      throw new Error(`Refusing to clone through a symlink: ${relPath}`);
    } else if (t3 && spawnSync('git', ['check-ignore', '-q', '--', relPath + '/'], { cwd: dest }).status !== 0) {
      skip('not ignored in this branch', relPath);
    } else if (mode === 'install') {
      skip(`this disk can't clone, so ${manager} install fills it`, relPath);
    } else {
      const stat = lstatSync(src);
      if (t3 && !stat.isDirectory()) {
        skip('not a directory', relPath);
        continue;
      }
      if (stat.isFile()) {
        const started = Date.now();
        copyFileSync(src, target, mode === 'clone' ? constants.COPYFILE_FICLONE : 0);
        log(`${verbs[mode]} ${relPath} (${Date.now() - started}ms)`);
      } else if (stat.isSymbolicLink()) {
        const started = Date.now();
        symlinkSync(readlinkSync(src), target);
        log(`${verbs[mode]} ${relPath} (${Date.now() - started}ms)`);
      } else {
        const item = { relPath, src, target, mode, isModules, skip: isModules ? TOOL_CACHES : [], dirMode: stat.mode & 0o7777 };
        if (isModules) item.sourceId = identity(src);
        if (mode === 'clone' && process.platform === 'darwin') {
          darwinCloneItems.push(item);
        } else {
          cpItems.push(item);
        }
      }
    }
  }

  // A nested mount can reject reflinks even after the checkout probe succeeded.
  const strict = process.platform === 'linux' && cloneable && cpItems.length > 0;
  let stage = t3 || strict ? stagingDir(gitDir) : null;
  let pendingInstall;
  try {
    const items = [...darwinCloneItems, ...cpItems];
    const copy = () => {
      if (stage) {
        for (const item of items) {
          item.target = join(stage, item.relPath);
          mkdirSync(dirname(item.target), { recursive: true });
        }
      }
      return copyDirectories(darwinCloneItems, cpItems, source, dest, install && !t3, verbs, log);
    };
    try {
      pendingInstall = copy();
    } catch (error) {
      if (!strict || error.code !== 'LAZARUS_REFLINK_UNAVAILABLE') throw error;
      if (t3) return skip('dependency reflink unavailable. Install in this worktree.');
      rmSync(stage, { recursive: true, force: true });
      stage = stagingDir(gitDir);
      for (const item of cpItems) {
        item.mode = 'copy';
        item.fallback = true;
      }
      pendingInstall = copy();
    }
    for (const item of items) {
      if (stage) {
        const target = join(dest, item.relPath);
        if (lexists(target)) {
          skip('already there', item.relPath);
          continue;
        }
        renameSync(item.target, target);
      }
      if (item.isModules) {
        run.result = { clone: 'cloned', copy: 'copied', hardlink: 'linked' }[item.mode];
        run.folders.push(item.sourceId);
        if (item.mode !== 'copy' && !pendingInstall) {
          if (item.bytes === null) run.bytes = null;
          else if (run.bytes !== null) run.bytes = (run.bytes ?? 0) + item.bytes;
        }
        if (item.relPath === 'node_modules') run.full = true;
      }
    }
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }

  if (run.folders.length) {
    const detail = skipped ? `, ${skipped} skipped (${run.reason})` : '';
    run.reason = `${run.folders.length} dependency folder${run.folders.length === 1 ? '' : 's'}${detail}`;
    run.full = Boolean(run.full && !skipped && lock && (t3 || (install && !pendingInstall)));
  }
  run.phase = 'assigning the worktree port';
  const slotNumber = slotFor(gitDir, shared);
  const first = config.port + slotNumber * PORTS_PER_SLOT;
  log(`port    ${first} (slot ${slotNumber})`);

  if (!install || t3) return;
  if (!pendingInstall) {
    log('install not needed');
    return;
  }
  log(`install ${pendingInstall.join(' ')}`);
  const [program, ...args] = pendingInstall;
  run.phase = `running ${program} install`;
  const { status, error } = spawnSync(program, args, { cwd: dest, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`${program} install failed in ${dest}`);
  run.result = 'installed';
  run.reason = `${program} install`;
}

function copyDirectories(darwinCloneItems, cpItems, source, dest, install, verbs, log) {
  // On macOS APFS, batch all directory clonefileat calls into one Perl process.
  // Parallel clonefileat workers contend on the APFS volume metadata lock and run slower.
  let darwinElapsed = 0;
  if (darwinCloneItems.length > 0) {
    const started = Date.now();
    const pairs = [];
    for (const item of darwinCloneItems) {
      const entries = item.skip.length ? readdirSync(item.src) : [];
      if (!entries.some((name) => item.skip.includes(name))) {
        pairs.push([item.src, item.target]);
      } else {
        mkdirSync(item.target, { mode: item.dirMode });
        for (const name of entries) {
          if (!item.skip.includes(name)) {
            pairs.push([join(item.src, name), join(item.target, name)]);
          }
        }
      }
    }
    if (!clonefiles(pairs)) {
      const fallbackArgs = cpArgsFor('clone');
      const fallbackTasks = [];
      const byTargetDir = new Map();
      for (const [from, to] of pairs) {
        if (lexists(to)) continue;
        const parent = dirname(to);
        if (existsSync(parent) && basename(from) === basename(to)) {
          if (!byTargetDir.has(parent)) byTargetDir.set(parent, []);
          byTargetDir.get(parent).push(from);
        } else {
          fallbackTasks.push({ args: fallbackArgs, sources: [from], target: to });
        }
      }
      for (const [targetDir, sources] of byTargetDir) {
        fallbackTasks.push(...chunkIntoTasks(fallbackArgs, sources, targetDir));
      }
      runCpTasks(fallbackTasks);
    }
    darwinElapsed = Date.now() - started;
  }

  // On Linux (Btrfs/XFS reflinks, ext4 copy/hardlink) and non-CoW modes, parallelize cp
  // across directories and large top-level entry lists.
  let cpElapsed = 0;
  if (cpItems.length > 0) {
    const started = Date.now();
    const tasks = [];
    for (const item of cpItems) {
      const args = cpArgsFor(item.mode);
      if (item.fallback) args.push('--reflink=auto');
      const entries = readdirSync(item.src);
      const hasSkipped = item.skip.length > 0 && entries.some((name) => item.skip.includes(name));
      if (hasSkipped || entries.length >= CP_SPLIT_THRESHOLD) {
        mkdirSync(item.target, { mode: item.dirMode });
        const rest = (hasSkipped ? entries.filter((name) => !item.skip.includes(name)) : entries).map((name) =>
          join(item.src, name),
        );
        if (rest.length > 0) {
          tasks.push(...chunkIntoTasks(args, rest, item.target));
        }
      } else {
        tasks.push({ args, sources: [item.src], target: item.target });
      }
    }
    runCpTasks(tasks);
    cpElapsed = Date.now() - started;
  }

  const hasModules = existsSync(join(dest, 'node_modules')) || cpItems.some((item) => item.relPath === 'node_modules');
  const pendingInstall = install ? installCommand(source, dest, hasModules) : null;
  const skipShims = pendingInstall?.[0] === 'pnpm';
  for (const [items, elapsed] of [
    [darwinCloneItems, darwinElapsed],
    [cpItems, cpElapsed],
  ]) {
    if (items.length === 0) continue;
    const batched = items.length > 1;
    let totalShimMs = 0;
    for (const item of items) {
      if (item.isModules && item.mode !== 'copy' && !pendingInstall) item.bytes = dependencyBytes(item.target);
      const shimStart = Date.now();
      const shims =
        item.isModules && !skipShims
          ? retargetBinShims(item.target, source, dest, { hardlinked: item.mode === 'hardlink' })
          : 0;
      const shimMs = Date.now() - shimStart;
      totalShimMs += shimMs;
      if (batched) {
        log(`${verbs[item.mode]} ${item.relPath}${shims ? ` (${shims} bin shims)` : ''}`);
      } else {
        log(`${verbs[item.mode]} ${item.relPath} (${elapsed + shimMs}ms${shims ? `, ${shims} bin shims` : ''})`);
      }
    }
    if (batched) {
      const uniform = items.every((item) => item.mode === items[0].mode);
      const verb = uniform ? verbs[items[0].mode] : 'sync   ';
      log(`${verb} ${items.length} folders (${elapsed + totalShimMs}ms)`);
    }
  }
  return pendingInstall;
}

export function hydrate(cwd, options = {}) {
  hydrateWithInfo(repoInfo(cwd), options, 'hydrate');
}

// Create a worktree for `branch` and hydrate it. Returns the worktree path.
export function add(cwd, branch, { path, base, ...options } = {}) {
  const { main, shared } = repoInfo(cwd);
  const dest = path
    ? resolve(cwd, path)
    : join(dirname(main), `${basename(main)}-${branch.replaceAll('/', '-')}`);
  // Hold the lock only while git creates the worktree metadata (commondir + ref) so
  // concurrent `add` calls can check out working-tree files in parallel.
  withRepoLock(shared, () => {
    const patterns = [`refs/heads/${branch}`];
    if (!base) patterns.push(`refs/remotes/*/${branch}`);
    const refs = git(cwd, 'for-each-ref', '--format=%(refname)', ...patterns).split('\n').filter(Boolean);
    const isLocal = refs.includes(`refs/heads/${branch}`);
    if (isLocal && base) {
      throw new Error(`Branch ${branch} already exists, so --base does not apply.`);
    }
    const hasRemote = refs.some((ref) => {
      if (!ref.startsWith('refs/remotes/')) return false;
      const slash = ref.indexOf('/', 'refs/remotes/'.length);
      return slash !== -1 && ref.slice(slash + 1) === branch;
    });
    const checkOut = isLocal || (!base && hasRemote);
    // --no-track: a new branch based on origin/main must not push to or pull from main.
    git(
      cwd,
      'worktree',
      'add',
      '--no-checkout',
      ...(checkOut ? [dest, branch] : ['--no-track', '-b', branch, dest, base ?? 'HEAD']),
    );
  });
  git(dest, 'reset', '--hard', '-q', 'HEAD');
  const realDest = realpathSync(dest);
  hydrateWithInfo({ main, shared, topLevel: realDest, gitDir: gitDirOf(realDest) ?? repoInfo(realDest).gitDir }, options, 'add');
  return dest;
}
