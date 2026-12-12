import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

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
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trimEnd();
    } catch (error) {
      if (attempt === 5 || !/failed to read .*commondir/.test(error.stderr ?? '')) throw error;
      sleep(50);
    }
  }
}

// The .git folder every worktree of the repo shares.
function commonDir(cwd) {
  return git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
}

// The main checkout is the folder that holds the shared .git. Found this way rather than
// with `git worktree list`, which fails if it reads a worktree another process is adding.
function mainWorktree(cwd) {
  const shared = commonDir(cwd);
  if (basename(shared) !== '.git') {
    throw new Error(`${shared} is not inside a checkout, so there is no main checkout to clone from.`);
  }
  return dirname(shared);
}

// macOS can clone a file or a whole folder in one clonefileat(2) call. Node has no
// binding for it, and Perl ships with every Mac. Syscall 462 is clonefileat; -2 is AT_FDCWD.
// Takes [source, target] pairs and clones them all in one Perl process.
// True only when every pair cloned.
function clonefiles(pairs) {
  const script = 'my $failed = 0; while (my ($from, $to) = splice(@ARGV, 0, 2)) { $failed++ if syscall(462, -2, $from, -2, $to, 0) != 0 } exit($failed ? 1 : 0)';
  return spawnSync('/usr/bin/perl', ['-e', script, ...pairs.flat()], { stdio: 'ignore' }).status === 0;
}

// Whether the disk can clone files from the main checkout into the worktree. It can't on
// ext4, or when the two sit on different volumes. Tried on one small file.
function canCloneBetween(source, dest) {
  const from = join(source, '.git', 'HEAD');
  const probe = mkdtempSync(join(dest, '.lazarus-probe-'));
  const to = join(probe, 'HEAD');
  try {
    return process.platform === 'darwin'
      ? clonefiles([[from, to]])
      : spawnSync('cp', ['--reflink=always', from, to], { stdio: 'ignore' }).status === 0;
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

// Copy a folder, leaving out the top-level entries named in skip. Without anything to skip,
// the folder is copied whole: on macOS that's one clonefileat call. Otherwise the target is
// made empty and every other entry is copied into it.
function copyTree(source, target, mode, skip = []) {
  const darwinClone = mode === 'clone' && process.platform === 'darwin';
  const args = {
    clone: process.platform === 'darwin' ? ['-cR'] : ['-R', '--reflink=auto'],
    // -P: with -l, GNU cp would follow symlinks and link their targets instead.
    hardlink: ['-RPl'],
    copy: ['-R'],
  }[mode];
  const cp = (from) => execFileSync('cp', [...args, ...from, target], { stdio: ['ignore', 'ignore', 'pipe'] });

  const entries = skip.length ? readdirSync(source) : [];
  if (!entries.some((name) => skip.includes(name))) {
    if (!(darwinClone && clonefiles([[source, target]]))) cp([source]);
    return;
  }

  mkdirSync(target, { mode: statSync(source).mode & 0o7777 });
  const rest = entries.filter((name) => !skip.includes(name)).map((name) => join(source, name));
  if (darwinClone && clonefiles(rest.map((from) => [from, join(target, basename(from))]))) return;
  // Copy what didn't clone, or everything off macOS.
  const missing = darwinClone ? rest.filter((from) => !lexists(join(target, basename(from)))) : rest;
  if (missing.length) cp(missing);
}

function lexists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// The repo's settings, from lazarus.json in the main checkout. One file for every
// worktree, so they all agree on the port base, and edits apply without a commit.
//   port:  first port of the main checkout's block (default 3000)
//   dev:   shell command that `lazarus dev` runs, with @port placeholders
//   clone: extra ignored paths to clone into each worktree, such as a data folder
//   hardlink: on a disk that can't clone, hard-link node_modules instead of copying it
export function readConfig(cwd) {
  const file = join(mainWorktree(cwd), 'lazarus.json');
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

export function ignoredPaths(source) {
  return git(source, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')
    .split('\0').filter(Boolean);
}

function sharedPaths(source, extra) {
  const found = ignoredPaths(source)
    .filter((entry) =>
      entry.endsWith('/')
        ? basename(entry) === 'node_modules'
        : /^\.env(\..+)?$/.test(basename(entry)),
    )
    .map((entry) => entry.replace(/\/$/, ''));
  const wanted = extra.map((path) => path.replace(/\/+$/, '')).filter((path) => existsSync(join(source, path)));
  return [...new Set([...found, ...wanted])];
}

// pnpm's .bin shims are scripts with the checkout's absolute path in NODE_PATH.
// Point the cloned ones at the worktree. npm's .bin entries are symlinks; skip them.
function retargetBinShims(nodeModules, source, dest) {
  const binDirs = execFileSync('find', [nodeModules, '-type', 'd', '-name', '.bin'], {
    encoding: 'utf8',
  }).split('\n').filter(Boolean);
  let count = 0;
  for (const dir of binDirs) {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (!lstatSync(file).isFile()) continue;
      const text = readFileSync(file, 'utf8');
      if (!text.includes(`${source}/`)) continue;
      // Replace the file rather than write into it: it may be a hard link to main's copy.
      const { mode } = lstatSync(file);
      rmSync(file);
      writeFileSync(file, text.replaceAll(`${source}/`, `${dest}/`), { mode });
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

// The checkout's own git dir: .git for the main checkout, .git/worktrees/<name> otherwise.
function ownGitDir(cwd) {
  return git(cwd, 'rev-parse', '--absolute-git-dir');
}

const readSlot = (file) => Number.parseInt(readFileSync(file, 'utf8'), 10);

// The slot a checkout already has, or null. Never assigns one.
function savedSlot(cwd) {
  const gitDir = ownGitDir(cwd);
  if (gitDir === commonDir(cwd)) return 0;
  const file = join(gitDir, 'lazarus-slot');
  return existsSync(file) ? readSlot(file) : null;
}

// The worktree's slot number. The main checkout is slot 0. A linked worktree gets the
// lowest free number the first time it asks, kept in its own git dir, so git frees it
// when the worktree is removed.
export function slot(cwd) {
  const gitDir = ownGitDir(cwd);
  const shared = commonDir(cwd);
  if (gitDir === shared) return 0;
  const file = join(gitDir, 'lazarus-slot');
  return withRepoLock(shared, () => {
    if (existsSync(file)) return readSlot(file);
    const worktrees = join(shared, 'worktrees');
    const taken = new Set(
      readdirSync(worktrees)
        .map((name) => join(worktrees, name, 'lazarus-slot'))
        .filter(existsSync)
        .map(readSlot),
    );
    let next = 1;
    while (taken.has(next)) next++;
    writeFileSync(file, `${next}\n`);
    return next;
  });
}

// The first port this worktree owns. Set the base for a repo with "port" in lazarus.json.
export function port(cwd) {
  return readConfig(cwd).port + slot(cwd) * PORTS_PER_SLOT;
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
  const probe = (host) =>
    new Promise((done) => {
      const socket = connect({ port: portNumber, host, timeout: 300 });
      const finish = (open) => {
        socket.destroy();
        done(open);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('timeout', () => finish(false));
    });
  return Promise.all([probe('127.0.0.1'), probe('::1')]).then(([v4, v6]) => v4 || v6);
}

// Where a checkout records the `lazarus run` processes started in it, one file per pid.
function runDir(cwd) {
  return join(ownGitDir(cwd), 'lazarus-run');
}

// Run a command with this worktree's port in PORT and in any @port placeholders.
// Fails before starting when something already listens on the first port and the
// command may listen there, instead of letting the server drift to whatever port is
// free. With `shell`, the command is one string for the shell. Resolves with the
// command's exit code.
export async function run(cwd, command, { shell = false, log = () => {} } = {}) {
  if (command.length === 0) throw new Error('Give a command to run, for example: lazarus run -- pnpm dev');
  const first = port(cwd);
  if (mayListenOnFirst(command) && (await isListening(first))) {
    throw new Error(`Port ${first} already has a server. Is this worktree's server already running?`);
  }
  const [program, ...args] = fillPorts(command, first);
  log(`port    ${first} (slot ${slot(cwd)})`);
  const child = spawn(program, args, {
    cwd,
    shell,
    stdio: 'inherit',
    env: { ...process.env, PORT: String(first), LAZARUS_PORT: String(first), LAZARUS_SLOT: String(slot(cwd)) },
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  // Recorded so `lazarus rm` can stop this command before it removes the worktree.
  const record = join(runDir(cwd), String(process.pid));
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, '');
  try {
    return await new Promise((done, fail) => {
      child.once('error', fail);
      child.once('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
    });
  } finally {
    rmSync(record, { force: true });
  }
}

// Run the repo's dev command from lazarus.json.
export function dev(cwd, options) {
  const command = readConfig(cwd).dev;
  if (!command) {
    throw new Error('No dev command. Add one to lazarus.json in the main checkout: { "dev": "pnpm dev --port @port" }');
  }
  return run(cwd, [command], { ...options, shell: true });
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
  const { port: base } = readConfig(cwd);
  const here = git(cwd, 'rev-parse', '--show-toplevel');
  return Promise.all(
    worktrees(cwd).map(async ({ path, branch }) => {
      const saved = savedSlot(path);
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
function stopRuns(cwd, log) {
  const dir = runDir(cwd);
  if (!existsSync(dir)) return;
  for (const pid of readdirSync(dir).map(Number)) {
    // A stale record can name a pid the system has since given to another program.
    const command = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
    if (!command.includes('lazarus')) continue;
    log(`stop    process ${pid}`);
    process.kill(pid, 'SIGTERM');
    for (const deadline = Date.now() + 5000; isAlive(pid); sleep(50)) {
      if (Date.now() > deadline) throw new Error(`Process ${pid} did not stop within 5 seconds.`);
    }
  }
}

// Stop a worktree's servers, remove it, and delete its branch if it is merged.
// `name` is a branch or a path. `force` also discards uncommitted changes.
export async function remove(cwd, name, { force = false, log = () => {} } = {}) {
  const main = mainWorktree(cwd);
  const target = worktrees(cwd).find((tree) => tree.branch === name || tree.path === resolve(cwd, name));
  if (!target) throw new Error(`No worktree for "${name}". Run lazarus list to see them.`);
  if (target.path === main) throw new Error('That is the main checkout. lazarus rm only removes linked worktrees.');

  stopRuns(target.path, log);
  const saved = savedSlot(target.path);
  const first = saved === null ? null : readConfig(cwd).port + saved * PORTS_PER_SLOT;
  if (!force && first !== null && (await isListening(first))) {
    throw new Error(`Port ${first} still has a server that lazarus did not start. Stop it, or pass --force.`);
  }

  git(main, 'worktree', 'remove', ...(force ? ['--force'] : []), target.path);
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
  if (previous) {
    if (previous.command === t3Action.command && previous.runOnWorktreeCreate && previous.async === false) {
      return 'Lazarus is already configured in t3.json.';
    }
    throw new Error('Existing T3 setup or Lazarus action. Add "lazarus hydrate --t3" to it manually.');
  }
  if (scripts.length >= 50) throw new Error('t3.json already has 50 actions.');
  scripts.push(t3Action);
  const temp = mkdtempSync(join(root, '.lazarus-init-'));
  try {
    writeFileSync(join(temp, 't3.json'), JSON.stringify(config, null, 2) + '\n', { mode: existing?.mode });
    renameSync(join(temp, 't3.json'), file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return `Configured t3.json for ${tools.join(' + ')}. Import the action in T3 with lazarus on PATH.`;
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
  const source = mainWorktree(cwd);
  const dest = git(cwd, 'rev-parse', '--show-toplevel');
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
export function installCommand(source, dest) {
  const installer = installerFor(dest);
  if (!installer) return null;
  const [lockfile, manager, args] = installer;
  const sourceLock = join(source, lockfile);
  const upToDate =
    existsSync(join(dest, 'node_modules')) &&
    existsSync(sourceLock) &&
    readFileSync(sourceLock).equals(readFileSync(join(dest, lockfile)));
  return upToDate ? null : [manager, ...args];
}

function matchesT3Path(path, expected) {
  return !path || (existsSync(path) && realpathSync(path) === expected);
}

// Only Lazarus owns this namespace inside the linked checkout's private Git directory.
function stagingDir(dest) {
  const dir = ownGitDir(dest);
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
export function hydrate(cwd, { install = true, t3 = false, log = () => {}, canClone = canCloneBetween } = {}) {
  const source = mainWorktree(cwd);
  const dest = git(cwd, 'rev-parse', '--show-toplevel');
  if (source === dest) {
    if (t3) return log('skip    main checkout');
    throw new Error('This is the main checkout. Run hydrate inside a linked worktree.');
  }

  if (t3 && (!matchesT3Path(process.env.T3CODE_WORKTREE_PATH, dest) ||
             !matchesT3Path(process.env.T3CODE_PROJECT_ROOT, source))) {
    return log('skip    T3 paths do not match this checkout');
  }
  const config = readConfig(source);
  const [lock, manager] = installerFor(dest) ?? [];
  if (t3 && (!lock || !sameInputs(source, dest, lock))) {
    return log('skip    dependency inputs differ or are missing. Install in this worktree.');
  }
  const cloneable = canClone(source, dest);
  if (t3 && !cloneable) return log('skip    no copy-on-write support. Install in this worktree.');
  const dependencies = dependencyMode({ cloneable, manager, install, hardlink: config.hardlink });
  const verbs = { clone: 'clone  ', hardlink: 'link   ', copy: 'copy   ' };

  const paths = sharedPaths(source, t3 ? [] : config.clone);
  if (t3 && !paths.some((path) => basename(path) === 'node_modules')) {
    return log('skip    no dependencies to clone. Install in the main checkout.');
  }
  for (const path of paths) {
    if (t3 && basename(path) !== 'node_modules') continue;
    const target = join(dest, path);
    // Only node_modules is ever hard-linked. A linked .env or data file would change
    // in every worktree at once.
    const mode = basename(path) === 'node_modules' ? dependencies : cloneable ? 'clone' : 'copy';
    if (lexists(target)) {
      log(`skip    ${path} (already there)`);
    } else if (!existsSync(dirname(target))) {
      log(`skip    ${path} (this branch has no ${dirname(path)})`);
    } else if (realpathSync(dirname(target)) !== dirname(target)) {
      throw new Error(`Refusing to clone through a symlink: ${path}`);
    } else if (t3 && spawnSync('git', ['check-ignore', '-q', '--', path + '/'], { cwd: dest }).status !== 0) {
      log(`skip    ${path} (not ignored in this branch)`);
    } else if (mode === 'install') {
      log(`skip    ${path} (this disk can't clone, so ${manager} install fills it)`);
    } else {
      const started = Date.now();
      const isModules = basename(path) === 'node_modules';
      // Publish only a finished clone so a retry cannot mistake a partial copy for an install.
      const temp = t3 ? stagingDir(dest) : null;
      const output = temp ? join(temp, 'node_modules') : target;
      try {
        copyTree(join(source, path), output, mode, isModules ? TOOL_CACHES : []);
        const shims = isModules ? retargetBinShims(output, source, dest) : 0;
        if (temp) {
          if (lexists(target)) {
            log(`skip    ${path} (already there)`);
            continue;
          }
          renameSync(output, target);
        }
        log(`${verbs[mode]} ${path} (${Date.now() - started}ms${shims ? `, ${shims} bin shims` : ''})`);
      } finally {
        if (temp) rmSync(temp, { recursive: true, force: true });
      }
    }
  }

  log(`port    ${port(dest)} (slot ${slot(dest)})`);

  if (!install || t3) return;
  const command = installCommand(source, dest);
  if (!command) {
    log('install not needed');
    return;
  }
  log(`install ${command.join(' ')}`);
  const [program, ...args] = command;
  const { status, error } = spawnSync(program, args, { cwd: dest, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error(`${program} install failed in ${dest}`);
}

// Create a worktree for `branch` and hydrate it. Returns the worktree path.
export function add(cwd, branch, { path, base, ...options } = {}) {
  const main = mainWorktree(cwd);
  const dest = path
    ? resolve(cwd, path)
    : join(dirname(main), `${basename(main)}-${branch.replaceAll('/', '-')}`);
  // One add at a time: git can fail reading a worktree another add is still creating.
  withRepoLock(commonDir(cwd), () => {
    const hasRef = (pattern) => git(cwd, 'for-each-ref', pattern) !== '';
    const isLocal = hasRef(`refs/heads/${branch}`);
    if (isLocal && base) {
      throw new Error(`Branch ${branch} already exists, so --base does not apply.`);
    }
    const checkOut = isLocal || (!base && hasRef(`refs/remotes/*/${branch}`));
    // --no-track: a new branch based on origin/main must not push to or pull from main.
    git(cwd, 'worktree', 'add', ...(checkOut ? [dest, branch] : ['--no-track', '-b', branch, dest, base ?? 'HEAD']));
  });
  hydrate(dest, options);
  return dest;
}
