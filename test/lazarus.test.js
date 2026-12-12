import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readHistory } from '../lib/history.js';
import {
  add,
  dependencyMode,
  fillPorts,
  hydrate,
  installCommand,
  list,
  port,
  readConfig,
  remove,
  run,
  slot,
} from '../lib/lazarus.js';

const BIN = fileURLToPath(new URL('../bin/lazarus.js', import.meta.url));

function git(cwd, ...args) {
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  return execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8' }).trim();
}

function put(root, path, content = '') {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

// Tests that force a successful probe also need a simulated clone on ext4.
function simulateLinuxClone(t, root) {
  if (process.platform !== 'linux') return;
  const bin = join(root, 'test-bin');
  const original = process.env.PATH;
  put(bin, 'cp', `#!/bin/sh
if [ "$2" = --reflink=always ]; then shift 2; set -- -RP "$@"; fi
exec /usr/bin/cp "$@"
`);
  chmodSync(join(bin, 'cp'), 0o755);
  process.env.PATH = bin + ':' + original;
  t.after(() => { process.env.PATH = original; });
}

// A repo at <tmp>/app with two commits. The first has no packages/a. The working
// copy then gets the ignored files a real project has: dependencies, env, build output.
function makeRepo(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lazarus-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'app');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, 'package.json', '{"name":"app"}');
  put(repo, 'package-lock.json', '{"lockfileVersion":3}');
  put(repo, '.gitignore', 'node_modules\n.env*\ndist\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const first = git(repo, 'rev-parse', 'HEAD');
  put(repo, 'packages/a/package.json', '{"name":"a"}');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'second');

  put(repo, 'node_modules/pkg/cli.js', 'original');
  chmodSync(join(repo, 'node_modules/pkg/cli.js'), 0o755);
  mkdirSync(join(repo, 'node_modules/.bin'));
  symlinkSync('../pkg/cli.js', join(repo, 'node_modules/.bin/pkg'));
  put(repo, 'packages/a/node_modules/dep/index.js', 'nested');
  put(repo, "node_modules/.vite/deps/dep.js", `import "${repo}/node_modules/pkg/cli.js"`);
  put(repo, 'packages/a/node_modules/.bin/tool', `export NODE_PATH="${repo}/node_modules/.pnpm"\n`);
  put(repo, '.env', 'SECRET=1');
  put(repo, 'packages/a/.env.local', 'LOCAL=1');
  put(repo, 'dist/bundle.js', 'built');
  return { root, repo, first };
}

// Ask the OS for a free port, then set the repo's base so slot 1 lands on it.
async function useFreePort(repo, extra = {}) {
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((done) => probe.once('listening', done));
  const free = probe.address().port;
  await new Promise((done) => probe.close(done));
  put(repo, 'lazarus.json', JSON.stringify({ port: free - 10, ...extra }));
  return free;
}

async function waitFor(condition, what) {
  for (const deadline = Date.now() + 10_000; !(await condition()); ) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

const lazarus = (cwd, ...args) => promisify(execFile)('node', [BIN, ...args], { cwd });

test('init preserves T3 actions and settings and refuses to replace another setup', async (t) => {
  const { repo } = makeRepo(t);
  const file = join(repo, 't3.json');
  const original = { iconPath: 'icon.png', scripts: [{ name: 'Test', command: 'npm test' }] };
  put(repo, 't3.json', JSON.stringify(original));
  await lazarus(repo, 'init');
  const result = JSON.parse(readFileSync(file, 'utf8'));
  const report = result.scripts.pop();
  assert.equal(report.command, 'lazarus status && lazarus history');
  assert.equal(report.runOnWorktreeCreate, false);
  const action = result.scripts.pop();
  assert.deepEqual(result, original);
  assert.equal(action.command, 'lazarus hydrate --t3');
  assert.equal(action.async, false);
  assert.equal(action.runOnWorktreeCreate, true);
  assert.match((await lazarus(repo, 'init')).stdout, /already configured/);
  put(repo, 't3.json', JSON.stringify({ scripts: [action] }));
  await lazarus(repo, 'init');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).scripts, [action, report]);
  put(repo, 't3.json', JSON.stringify({ scripts: [{ ...report, command: 'custom' }] }));
  await assert.rejects(lazarus(repo, 'init'), /different command/);
  const busy = Array.from({ length: 49 }, (_, i) => ({ name: `Test ${i}`, command: 'npm test' }));
  put(repo, 't3.json', JSON.stringify({ scripts: busy }));
  assert.match((await lazarus(repo, 'init')).stdout, /No room for the report/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).scripts, [...busy, action]);
  assert.match((await lazarus(repo, 'init')).stdout, /already configured/);
  const conflict = '{"scripts":[{"name":"Setup","runOnWorktreeCreate":true,"command":"npm ci"}]}';
  put(repo, 't3.json', conflict);
  await assert.rejects(lazarus(repo, 'init'), /Existing T3 setup/);
  assert.equal(readFileSync(file, 'utf8'), conflict);
  rmSync(file);
  symlinkSync('package.json', file);
  await assert.rejects(lazarus(repo, 'init'), /regular t3.json/);
});

test('status keeps clone evidence on a retry but does not assign it to a reused path', async (t) => {
  const { repo, root } = makeRepo(t);
  simulateLinuxClone(t, root);
  const dest = join(root, 'topic');
  assert.match((await lazarus(repo, 'history')).stdout, /No recorded Lazarus runs/);
  git(repo, 'worktree', 'add', '-q', '-b', 'topic', dest);
  const options = { t3: true, canClone: () => true };
  hydrate(dest, options);
  hydrate(dest, options);
  const status = (await lazarus(dest, 'status')).stdout;
  assert.match(status, /\* topic .*\n.*skipped .*already there\n.*Last reuse .*cloned/);
  const { stdout } = await lazarus(repo, 'history');
  assert.match(stdout, /2 runs .*1 skipped, 1 cloned/s);
  assert.match(stdout, /Time saved unknown/);
  const journal = join(repo, '.git/lazarus-history.jsonl');
  assert.equal(statSync(journal).mode & 0o077, 0);
  assert.doesNotMatch(readFileSync(journal, 'utf8'), /SECRET|\.env/);
  git(repo, 'worktree', 'remove', '--force', dest);
  git(repo, 'worktree', 'add', '-q', dest, 'topic');
  assert.doesNotMatch((await lazarus(dest, 'status')).stdout, /cloned|skipped/);
  assert.match((await lazarus(dest, 'history')).stdout, /topic .*cloned/);
});

test('history distinguishes T3 skips and setup failures without copying error text', async (t) => {
  const { repo, root } = makeRepo(t);
  const dest = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  put(dest, 'package.json', '{}');
  const env = { ...process.env, T3CODE_PROJECT_ROOT: repo, T3CODE_WORKTREE_PATH: dest };
  await promisify(execFile)('node', [BIN, 'hydrate', '--t3'], { cwd: dest, env });
  put(repo, 'lazarus.json', '{"private": "sample"}');
  await assert.rejects(lazarus(dest, 'hydrate'), /unknown key/);
  const { stdout } = await lazarus(dest, 'history');
  assert.match(stdout, /T3  skipped .*inputs differ/);
  assert.match(stdout, /hydrate  failed .*reading lazarus.json/);
  assert.match(stdout, /2 runs \(1 T3\)/);
  assert.doesNotMatch(readFileSync(join(repo, '.git/lazarus-history.jsonl'), 'utf8'), /private|sample/);
});

test('history estimates only shared data, skips tool caches and requires a complete reuse for timing', async (t) => {
  const { repo, root } = makeRepo(t);
  simulateLinuxClone(t, root);
  put(repo, 'node_modules/.cache/large', 'x'.repeat(50000));
  git(repo, 'config', '--local', 'lazarus.installMs', '30000');
  add(repo, 'copied', { install: false, canClone: () => false });
  add(repo, 'cloned', { canClone: () => true });
  const { stdout } = await lazarus(repo, 'history');
  assert.match(stdout, /add  copied/);
  assert.match(stdout, /Estimated data avoided vs full copies +\d+ B/);
  assert.match(stdout, /Estimated time saved .*vs 1 install at 30\.00s/);
  const runs = readHistory(join(repo, '.git'));
  assert.equal(runs.length, 2);
  const bytes = 8 + 6 + statSync(join(repo, 'packages/a/node_modules/.bin/tool')).size;
  assert.ok(stdout.includes(`~${bytes} B`));
  assert.ok(stdout.includes(`Estimated data avoided vs full copies   ${bytes} B`));
  git(repo, 'config', '--local', 'lazarus.installMs', '1');
  assert.match((await lazarus(repo, 'history')).stdout, /Estimated time lost/);
  put(repo, 'node_modules/pkg/cli.js', 'larger original');
  assert.ok((await lazarus(repo, 'history')).stdout.includes(`~${bytes} B`));
  rmSync(join(repo, 'node_modules'), { recursive: true });
  assert.ok((await lazarus(repo, 'history')).stdout.includes(`~${bytes} B`));
  const { bytes: recorded, ...legacy } = runs[0];
  assert.equal(recorded, bytes);
  put(repo, '.git/lazarus-history.jsonl', JSON.stringify(legacy));
  assert.match((await lazarus(repo, 'history')).stdout, /cloned .*size unavailable/);
});

test('weekly totals cover more than the recent rows and tolerate an interrupted write', async (t) => {
  const { repo } = makeRepo(t);
  const file = join(repo, '.git/lazarus-history.jsonl');
  const entries = Array.from({ length: 22 }, (_, n) => JSON.stringify({
    id: String(n), at: Date.now() - (n ? n : 8 * 86400000), source: 'T3', tree: 'old',
    worktree: 'old', result: n === 1 ? 'unfinished' : 'skipped', ms: 0, folders: [], reason: 'test',
  }));
  writeFileSync(file, entries.join('\n') + '\n{"incomplete":');
  hydrate(repo, { t3: true });
  const { stdout, stderr } = await lazarus(repo, 'history');
  assert.match(stderr, /Ignored 1 invalid/);
  assert.equal(stdout.match(/old  \d/g).length, 19);
  assert.match(stdout, /22 runs \(21 T3\)/);
  assert.match(stdout, /1 unfinished/);
});

test('an unsafe journal cannot redirect writes or prevent setup', async (t) => {
  const { repo } = makeRepo(t);
  symlinkSync('../.env', join(repo, '.git/lazarus-history.jsonl'));
  const { stderr, stdout } = await lazarus(repo, 'hydrate', '--t3');
  assert.match(stdout, /main checkout/);
  assert.match(stderr, /could not start recording/);
  assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'SECRET=1');
  await assert.rejects(lazarus(repo, 'history'), /Unsafe Lazarus history/);
});

test('T3 clones only ignored dependencies and keeps agent edits on retry', async (t) => {
  const { root, repo } = makeRepo(t);
  simulateLinuxClone(t, root);
  const dest = join(root, 't3 worktree');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  put(repo, 'lazarus.json', '{"clone":["dist"]}');
  const options = { t3: true, canClone: () => true };
  assert.match((await lazarus(repo, 'hydrate', '--t3')).stdout, /main checkout/);
  hydrate(dest, { t3: true, canClone: () => false });
  assert.ok(!existsSync(join(dest, 'node_modules')));
  hydrate(dest, options);
  for (const file of ['dist', '.env', 'packages/a/.env.local', 'node_modules/.vite']) {
    assert.ok(!existsSync(join(dest, file)), file);
  }
  assert.ok(existsSync(join(dest, 'packages/a/node_modules/dep/index.js')));
  put(dest, 'node_modules/pkg/cli.js', 'mine');
  hydrate(dest, options);
  assert.equal(readFileSync(join(dest, 'node_modules/pkg/cli.js'), 'utf8'), 'mine');
  assert.equal(readFileSync(join(repo, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
  assert.equal(git(dest, 'status', '--porcelain'), '');
});

test('T3 leaves mismatched inputs alone, including workspace changes', async (t) => {
  const { root, repo } = makeRepo(t);
  const dest = join(root, 'other');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  assert.match((await lazarus(repo, 'doctor')).stdout, /Stack: npm/);
  for (const path of ['package-lock.json', 'packages/a/package.json']) {
    put(dest, path, '{}');
    assert.match((await lazarus(dest, 'hydrate', '--t3')).stdout, /inputs differ/);
    assert.ok(!existsSync(join(dest, 'node_modules')));
    git(dest, 'restore', path);
  }
  put(dest, '.gitignore', '.env*\n');
  hydrate(dest, { t3: true, canClone: () => true });
  assert.ok(!existsSync(join(dest, 'node_modules')));
});

test('a T3 retry discards only abandoned staging directories', async (t) => {
  const { root, repo } = makeRepo(t);
  simulateLinuxClone(t, root);
  const dest = join(root, 'retry');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  const dir = git(dest, 'rev-parse', '--absolute-git-dir');
  const exited = execFileSync('node', ['-p', 'process.pid'], { encoding: 'utf8' }).trim();
  const stale = `lazarus-clone-${exited}-ABC123`;
  const live = `lazarus-clone-${process.pid}-DEF456`;
  put(dir, stale + '/node_modules/partial');
  put(dir, live + '/node_modules/partial');
  put(dest, stale + '/important');
  const { stdout } = await promisify(execFile)('node', [BIN, 'hydrate', '--t3'], {
    cwd: dest, env: { ...process.env, T3CODE_WORKTREE_PATH: join(root, 'missing') },
  });
  assert.match(stdout, /paths do not match/);
  assert.ok(!existsSync(join(dest, 'node_modules')));
  hydrate(dest, { t3: true, canClone: () => true });
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('lazarus-clone-')), [live]);
  assert.ok(existsSync(join(dest, stale, 'important')));
  assert.ok(existsSync(join(dest, 'node_modules/pkg/cli.js')));
});

test('T3 never follows linked directories when rewriting nested bin shims', (t) => {
  const { root, repo } = makeRepo(t);
  simulateLinuxClone(t, root);
  const dest = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  const text = `export NODE_PATH="${repo}/node_modules"\n`;
  put(repo, 'original/.bin/tool', text);
  for (const name of ['.pnpm/pkg/node_modules/.bin', '.pnpm/alt/node_modules', 'pkg/node_modules', '@scope/lib/node_modules']) {
    const path = join(repo, 'node_modules', name);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(join(repo, 'original', name.endsWith('.bin') ? '.bin' : ''), path);
  }
  hydrate(dest, { t3: true, canClone: () => true });
  assert.equal(readFileSync(join(repo, 'original/.bin/tool'), 'utf8'), text);
  assert.ok(lstatSync(join(dest, 'node_modules/.pnpm/pkg/node_modules/.bin')).isSymbolicLink());
});

test('Linux rejects a partial reflink without publishing it or claiming savings', { skip: process.platform !== 'linux' }, async (t) => {
  const { root, repo } = makeRepo(t);
  const dest = join(root, 'retry');
  git(repo, 'worktree', 'add', '-q', '--detach', dest);
  const path = process.env.PATH;
  put(root, 'bin/cp', `#!/bin/sh
if [ "$2" = --reflink=always ]; then
  awk 'BEGIN {for (i=0; i<18000; i++) print "cp: failed to clone target from source: Invalid cross-device link"}' >&2
  exit 1
fi
exec /usr/bin/cp "$@"
`);
  chmodSync(join(root, 'bin/cp'), 0o755);
  process.env.PATH = join(root, 'bin') + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const options = { canClone: () => true };
  hydrate(dest, { ...options, t3: true });
  assert.ok(!existsSync(join(dest, 'node_modules')));
  assert.ok(!existsSync(join(dest, 'packages/a/node_modules')));
  assert.match((await lazarus(dest, 'history')).stdout, /skipped .*reflink/);
  const manual = add(repo, 'manual', { ...options, install: false });
  assert.equal(readFileSync(join(manual, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
  assert.equal(readHistory(join(repo, '.git'))[0].result, 'copied');
  put(root, 'bin/cp', `#!/bin/sh
echo "cp: failed to clone 'target' from 'source': Operation not supported" >&2
echo "cp: Permission denied" >&2
exit 1
`);
  assert.throws(() => hydrate(dest, { ...options, t3: true }), /Permission denied/);
  assert.ok(!existsSync(join(dest, 'node_modules')));
  assert.equal(readHistory(join(repo, '.git'))[0].result, 'failed');
});

test('usage counts shared data once and skips symlinks and unrelated output', async (t) => {
  const { root, repo } = makeRepo(t);
  const other = join(root, 'other');
  git(repo, 'worktree', 'add', '-q', '--detach', other);
  mkdirSync(join(other, 'node_modules'));
  put(repo, 'node_modules/big', 'x'.repeat(4096));
  linkSync(join(repo, 'node_modules/big'), join(other, 'node_modules/big'));
  symlinkSync(repo, join(other, 'node_modules/loop'));
  put(repo, 'src-tauri/Cargo.toml');
  put(repo, 'src-tauri/target/debug/example', 'bin');
  appendFileSync(join(repo, '.gitignore'), 'target/\n');
  const { stdout } = await lazarus(repo, 'usage');
  assert.match(stdout, /node_modules +4.0 KiB logical, 4.0 KiB already counted/);
  assert.match(stdout, /src-tauri\/target +3 B/);
  assert.doesNotMatch(stdout, /dist\//);
});

function oldCache(root, path) {
  put(root, join(path, 'cache.bin'), 'old');
  const old = new Date(Date.now() - 16 * 86400000);
  utimesSync(join(root, path, 'cache.bin'), old, old);
  utimesSync(join(root, path), old, old);
}

test('gc previews stale caches, keeps recent reads and never removes worktrees or dependencies', async (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'old', { install: false });
  const cache = 'node_modules/.cache';
  oldCache(dest, cache);
  oldCache(repo, cache);
  const recentlyUsed = join(repo, cache, 'cache.bin');
  utimesSync(recentlyUsed, new Date(), new Date(0));
  const preview = await lazarus(repo, 'gc');
  assert.ok(preview.stdout.includes('would remove  ' + join(dest, cache)));
  assert.ok(existsSync(join(dest, cache)));
  await assert.rejects(lazarus(repo, 'gc', '--apply', 'unknown'), /Usage/);
  await lazarus(repo, 'gc', '--apply');
  assert.ok(!existsSync(join(dest, cache)));
  assert.ok(existsSync(recentlyUsed));
  assert.ok(existsSync(join(dest, 'node_modules/pkg/cli.js')));
  assert.ok(existsSync(join(dest, '.env')));
});

test('gc protects locked and dirty worktrees, symlinks and private files', async (t) => {
  const { root, repo } = makeRepo(t);
  const dest = add(repo, 'locked', { install: false });
  const cache = 'node_modules/.cache';
  oldCache(dest, cache);
  git(repo, 'worktree', 'lock', dest);
  oldCache(repo, cache);
  put(repo, 'unfinished.txt');
  await lazarus(repo, 'gc', '--apply');
  assert.ok(existsSync(join(dest, cache)));
  assert.ok(existsSync(join(repo, cache)));
  rmSync(join(repo, 'unfinished.txt'));
  const outside = join(root, 'outside');
  oldCache(outside, '.cache');
  symlinkSync(outside, join(repo, 'node_modules/link'));
  symlinkSync(join(outside, '.cache'), join(repo, 'packages/a/node_modules/.cache'));
  put(repo, join(cache, '.env.local'), 'private');
  utimesSync(join(repo, cache, '.env.local'), 1, 1);
  utimesSync(join(repo, cache), 1, 1);
  await lazarus(repo, 'gc', '--apply');
  assert.ok(existsSync(join(outside, '.cache/cache.bin')));
  assert.ok(existsSync(join(repo, cache, '.env.local')));
});

test('add creates a worktree with its own runnable copy of dependencies and env files', (t) => {
  const { root, repo } = makeRepo(t);

  const dest = add(repo, 'feature', { install: false });

  assert.equal(dest, join(root, 'app-feature'));
  assert.equal(git(dest, 'branch', '--show-current'), 'feature');
  assert.equal(readFileSync(join(dest, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
  assert.equal(statSync(join(dest, 'node_modules/pkg/cli.js')).mode & 0o777, 0o755);
  assert.ok(lstatSync(join(dest, 'node_modules/.bin/pkg')).isSymbolicLink());
  assert.equal(readFileSync(join(dest, 'packages/a/node_modules/dep/index.js'), 'utf8'), 'nested');
  assert.equal(
    readFileSync(join(dest, 'packages/a/node_modules/.bin/tool'), 'utf8'),
    `export NODE_PATH="${dest}/node_modules/.pnpm"\n`,
    'pnpm bin shims point at the worktree',
  );
  assert.equal(existsSync(join(dest, "node_modules/.vite")), false, "tool caches stay behind");
  assert.equal(readlinkSync(join(dest, 'node_modules/.bin/pkg')), '../pkg/cli.js');
  assert.equal(readFileSync(join(dest, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(readFileSync(join(dest, 'packages/a/.env.local'), 'utf8'), 'LOCAL=1');
  assert.equal(existsSync(join(dest, 'dist')), false, 'build output stays behind');
  assert.equal(git(dest, 'status', '--porcelain'), '', 'cloned files stay ignored');

  appendFileSync(join(dest, 'node_modules/pkg/cli.js'), ' changed');
  assert.equal(readFileSync(join(repo, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
});

test('tool caches are never read: one lazarus cannot open does not stop add', (t) => {
  const { repo } = makeRepo(t);
  put(repo, 'node_modules/.cache/webpack/pack.gz', 'cache');
  chmodSync(join(repo, 'node_modules/.cache/webpack'), 0o000);
  let dest;
  try {
    dest = add(repo, 'feature', { install: false });
  } finally {
    chmodSync(join(repo, 'node_modules/.cache/webpack'), 0o755);
  }

  assert.equal(readFileSync(join(dest, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
  assert.equal(readlinkSync(join(dest, 'node_modules/.bin/pkg')), '../pkg/cli.js');
  assert.equal(existsSync(join(dest, 'node_modules/.cache')), false);
  assert.equal(existsSync(join(repo, 'node_modules/.vite/deps/dep.js')), true, "main's cache is untouched");
});

test('the lazarus command names the folder safely for a branch with a slash', (t) => {
  const { root, repo } = makeRepo(t);

  const output = execFileSync('node', [BIN, 'add', 'feat/login', '--no-install'], {
    cwd: repo,
    encoding: 'utf8',
  });

  assert.match(output, /(clone|copy) +node_modules/);
  assert.ok(output.includes(`ready   ${join(root, 'app-feat-login')}`));
  assert.ok(existsSync(join(root, 'app-feat-login/node_modules/pkg/cli.js')));
});

test('add checks out an existing branch and rejects --base for it', (t) => {
  const { repo, first } = makeRepo(t);
  git(repo, 'branch', 'existing', first);

  assert.throws(() => add(repo, 'existing', { base: 'main', install: false }), /already exists/);
  const dest = add(repo, 'existing', { install: false });

  assert.equal(git(dest, 'rev-parse', 'HEAD'), first);
});

test('a new branch based on a remote branch does not track it', (t) => {
  const { repo } = makeRepo(t);
  git(repo, 'remote', 'add', 'origin', repo);
  git(repo, 'fetch', '-q', 'origin');

  const dest = add(repo, 'feature', { base: 'origin/main', install: false });

  assert.equal(git(dest, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
  assert.equal(git(repo, 'for-each-ref', '--format=%(upstream)', 'refs/heads/feature'), '');
});

test('add skips a nested node_modules when the branch has no folder for it', (t) => {
  const { repo, first } = makeRepo(t);

  const dest = add(repo, 'old', { base: first, install: false });

  assert.equal(existsSync(join(dest, 'packages')), false);
  assert.ok(existsSync(join(dest, 'node_modules/pkg/cli.js')));
  const [run] = readHistory(join(repo, '.git'));
  assert.equal(run.full, false);
  assert.match(run.reason, /1 skipped \(parent folder missing\)/);
});

test('hydrate fills a worktree made by plain git and keeps files already there', (t) => {
  const { root, repo } = makeRepo(t);
  const dest = join(root, 'other');
  git(repo, 'worktree', 'add', '-q', '-b', 'other', dest);
  put(dest, '.env', 'MINE=1');

  hydrate(dest, { install: false });

  assert.equal(readFileSync(join(dest, '.env'), 'utf8'), 'MINE=1');
  assert.ok(existsSync(join(dest, 'node_modules/pkg/cli.js')));
  assert.throws(() => hydrate(repo, { install: false }), /main checkout/);
});

test('an install is needed only when the lockfile differs or dependencies are missing', (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'deps', { install: false });
  const npmInstall = ['npm', 'install', '--prefer-offline', '--no-audit', '--no-fund'];

  assert.equal(installCommand(repo, dest), null);

  put(dest, 'package-lock.json', '{"lockfileVersion":3,"changed":true}');
  assert.deepEqual(installCommand(repo, dest), npmInstall);

  put(dest, 'package-lock.json', '{"lockfileVersion":3}');
  rmSync(join(dest, 'node_modules'), { recursive: true });
  assert.deepEqual(installCommand(repo, dest), npmInstall);
});

test('worktrees made at the same moment get different slots, and a removed one frees its slot', async (t) => {
  const { root, repo } = makeRepo(t);
  const run = promisify(execFile);

  await Promise.all(
    [1, 2, 3, 4, 5].map((n) => run('node', [BIN, 'add', `agent-${n}`, '--no-install'], { cwd: repo })),
  );
  const slots = [1, 2, 3, 4, 5].map((n) => slot(join(root, `app-agent-${n}`)));
  const runs = readHistory(join(repo, '.git'));
  assert.equal(new Set(runs.map((run) => run.tree)).size, 5);
  assert.ok(runs.every((run) => ['cloned', 'copied'].includes(run.result)));

  assert.deepEqual([...slots].sort(), [1, 2, 3, 4, 5]);
  assert.equal(slot(repo), 0);
  const freed = slots[2];
  git(repo, 'worktree', 'remove', '--force', join(root, 'app-agent-3'));
  assert.equal(slot(add(repo, 'agent-6', { install: false })), freed);
  assert.equal(slot(join(root, 'app-agent-1')), slots[0], 'a slot never changes');
});

test('ports come in blocks of ten from a base the repo can set', (t) => {
  const { repo } = makeRepo(t);
  const first = add(repo, 'one', { install: false });
  const second = add(repo, 'two', { install: false });

  assert.deepEqual([port(repo), port(first), port(second)], [3000, 3010, 3020]);
  put(repo, 'lazarus.json', '{ "port": 5173 }');
  assert.deepEqual([port(repo), port(first), port(second)], [5173, 5183, 5193]);
  assert.deepEqual(fillPorts(['--port', '@port', 'API=@port+1', '@portal'], 5183), [
    '--port',
    '5183',
    'API=5184',
    '@portal',
  ]);
});

test('lazarus run passes the port to the command and refuses a port already in use', async (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'server', { install: false });
  const expected = await useFreePort(repo);
  assert.equal(port(dest), expected);
  const script = 'console.log(process.env.PORT, process.env.LAZARUS_SLOT, process.argv[1])';

  const output = execFileSync('node', [BIN, 'run', '--', 'node', '-e', script, '@port+2'], {
    cwd: dest,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.equal(output.trim(), `${expected} 1 ${expected + 2}`);

  const busy = createServer().listen(expected, '127.0.0.1');
  t.after(() => busy.close());
  await new Promise((done) => busy.once('listening', done));
  const attempt = (...args) =>
    promisify(execFile)('node', [BIN, 'run', '--', 'node', '-e', '1', ...args], { cwd: dest }).then(
      () => null,
      (error) => error,
    );
  const refused = await attempt();
  assert.equal(refused?.code, 1);
  assert.match(refused.stderr, new RegExp(`Port ${expected} already has a server`));
  assert.equal(await attempt('@port+1'), null, 'a command naming only @port+N is not checked');
  assert.equal((await attempt('@port', '@port+1'))?.code, 1, 'a command naming @port is checked');
});

test('the placeholder survives a zsh or bash command line that redirects output', (t) => {
  const { root, repo } = makeRepo(t);
  const dest = add(repo, 'shell', { install: false });
  const script = join(root, 'argv.js');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const out = join(root, 'out.txt');

  for (const shell of ['/bin/zsh', '/bin/bash'].filter(existsSync)) {
    execFileSync(shell, ['-c', `node ${BIN} run -- node ${script} --port @port > ${out} 2>/dev/null`], {
      cwd: dest,
    });
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), ['--port', String(port(dest))], shell);
  }
});

test('lazarus.json adds paths to clone and rejects settings it does not know', (t) => {
  const { repo } = makeRepo(t);
  put(repo, 'lazarus.json', '{ "clone": ["dist", "missing"] }');

  const dest = add(repo, 'with-data', { install: false });
  assert.equal(readFileSync(join(dest, 'dist/bundle.js'), 'utf8'), 'built');
  appendFileSync(join(dest, 'dist/bundle.js'), ' changed');
  assert.equal(readFileSync(join(repo, 'dist/bundle.js'), 'utf8'), 'built');

  for (const bad of ['{ "prot": 1 }', '{ "port": "3000" }', '{ "clone": ["../x"] }', '{ nope']) {
    put(repo, 'lazarus.json', bad);
    assert.throws(() => readConfig(dest), /lazarus\.json/, bad);
  }
});

test('lazarus dev runs the configured command through a shell on the worktree port', async (t) => {
  const { root, repo } = makeRepo(t);
  const dest = add(repo, 'dev', { install: false });
  await assert.rejects(lazarus(dest, 'dev'), /No dev command/);

  const script = join(root, 'show.js');
  writeFileSync(script, 'console.log(process.env.PORT, process.env.API, process.argv[2])');
  const expected = await useFreePort(repo, { dev: `API=@port+1 node ${script} @port && echo done` });

  const { stdout } = await lazarus(dest, 'dev');
  assert.equal(stdout.trim(), `${expected} ${expected + 1} ${expected}\ndone`);
});

test('list shows each worktree with its port and whether a server is up', async (t) => {
  const { root, repo } = makeRepo(t);
  const first = add(repo, 'one', { install: false });
  const plain = join(root, 'plain');
  git(repo, 'worktree', 'add', '-q', '-b', 'plain', plain);
  const expected = await useFreePort(repo);
  const server = createServer().listen(expected, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((done) => server.once('listening', done));

  assert.deepEqual(await list(first), [
    { path: repo, branch: 'main', port: expected - 10, up: false, current: false },
    { path: first, branch: 'one', port: expected, up: true, current: true },
    { path: plain, branch: 'plain', port: null, up: false, current: false },
  ]);
  const { stdout } = await lazarus(repo, 'list');
  assert.match(stdout, new RegExp(`\\* +main +${expected - 10} +- +${repo}\\n +one +${expected} +up `));
});

test('rm stops the worktree server, removes the worktree, and deletes a merged branch', async (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'done', { install: false });
  const expected = await useFreePort(repo);
  const serve = 'require("node:http").createServer((_, res) => res.end("hi")).listen(process.env.PORT, "127.0.0.1")';
  const server = spawn('node', [BIN, 'run', '--', 'node', '-e', serve], { cwd: dest, stdio: 'ignore' });
  t.after(() => server.kill());
  const exited = new Promise((done) => server.once('exit', done));
  const isUp = async () => (await list(repo)).find((tree) => tree.branch === 'done')?.up;
  await waitFor(isUp, 'the server to start');

  const { stdout } = await lazarus(repo, 'rm', 'done');

  await exited;
  assert.match(stdout, /stop +process \d+\nremoved .*app-done\ndeleted branch done/);
  assert.equal(existsSync(dest), false);
  assert.equal(git(repo, 'branch', '--list', 'done'), '');
  const probe = createServer().listen(expected, '127.0.0.1');
  await new Promise((done, fail) => probe.once('listening', done).once('error', fail));
  probe.close();
});

test('rm keeps unmerged work: a dirty worktree needs --force and an unmerged branch stays', async (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'wip', { install: false });
  put(dest, 'feature.txt', 'new work');
  git(dest, 'add', '.');
  git(dest, 'commit', '-q', '-m', 'work');
  put(dest, 'package.json', '{"name":"edited"}');

  await assert.rejects(lazarus(repo, 'rm', 'wip'), /modified or untracked files/);
  assert.ok(existsSync(dest));
  await assert.rejects(lazarus(repo, 'rm', 'main'), /main checkout/);
  await assert.rejects(lazarus(repo, 'rm', 'nope'), /No worktree for "nope"/);

  const { stdout } = await lazarus(dest, 'rm', 'wip', '--force');
  assert.match(stdout, /kept +branch wip \(not merged\)/);
  assert.equal(existsSync(dest), false);
  assert.equal(git(repo, 'branch', '--list', 'wip').trim(), 'wip');
});

test('without copy-on-write, pnpm and bun install and other repos get a full copy', (t) => {
  const mode = (manager, extra = {}) =>
    dependencyMode({ cloneable: false, manager, install: true, hardlink: false, ...extra });

  assert.equal(mode('pnpm', { cloneable: true }), 'clone');
  assert.equal(mode('pnpm'), 'install');
  assert.equal(mode('bun'), 'install');
  assert.equal(mode('pnpm', { install: false }), 'copy', '--no-install still has to produce node_modules');
  assert.equal(mode('npm'), 'copy');
  assert.equal(mode('npm', { hardlink: true }), 'hardlink');
  assert.equal(mode('pnpm', { hardlink: true }), 'install');

  const { repo } = makeRepo(t);
  const log = [];
  const dest = add(repo, 'plain-copy', { install: false, canClone: () => false, log: (line) => log.push(line) });
  assert.ok(log.some((line) => /^copy +node_modules/.test(line)), log.join('\n'));
  assert.equal(readFileSync(join(dest, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
  assert.notEqual(statSync(join(dest, 'node_modules/pkg/cli.js')).ino, statSync(join(repo, 'node_modules/pkg/cli.js')).ino);
});

test('hardlink mode shares node_modules files but never .env files or rewritten shims', (t) => {
  const { repo } = makeRepo(t);
  put(repo, 'lazarus.json', '{ "hardlink": true }');
  const shim = 'packages/a/node_modules/.bin/tool';
  const mainShim = readFileSync(join(repo, shim), 'utf8');

  const dest = add(repo, 'linked', { install: false, canClone: () => false });

  assert.equal(readHistory(join(repo, '.git'))[0].result, 'linked');
  const inode = (root, path) => statSync(join(root, path)).ino;
  assert.equal(inode(dest, 'node_modules/pkg/cli.js'), inode(repo, 'node_modules/pkg/cli.js'));
  assert.ok(lstatSync(join(dest, 'node_modules/.bin/pkg')).isSymbolicLink());
  assert.notEqual(inode(dest, '.env'), inode(repo, '.env'));
  assert.equal(readFileSync(join(dest, shim), 'utf8'), `export NODE_PATH="${dest}/node_modules/.pnpm"\n`);
  assert.equal(readFileSync(join(repo, shim), 'utf8'), mainShim, "main's shim is untouched");
  assert.equal(existsSync(join(repo, 'node_modules/.vite')), true, "main's cache is untouched");
});

test('entry-by-entry cloning keeps top-level pnpm and workspace symlinks as symlinks', (t) => {
  const { repo } = makeRepo(t);
  put(repo, 'node_modules/.pnpm/dep@1.0.0/node_modules/dep/index.js', 'dep');
  symlinkSync('.pnpm/dep@1.0.0/node_modules/dep', join(repo, 'node_modules/dep'));
  symlinkSync('../packages/a', join(repo, 'node_modules/workspace-a'));
  symlinkSync('missing-target', join(repo, 'node_modules/dangling'));

  const dest = add(repo, 'symlinks', { install: false });

  assert.ok(lstatSync(join(dest, 'node_modules/dep')).isSymbolicLink(), 'pnpm dep stays a symlink');
  assert.equal(readlinkSync(join(dest, 'node_modules/dep')), '.pnpm/dep@1.0.0/node_modules/dep');
  assert.ok(lstatSync(join(dest, 'node_modules/workspace-a')).isSymbolicLink(), 'workspace link stays a symlink');
  assert.equal(readlinkSync(join(dest, 'node_modules/workspace-a')), '../packages/a');
  assert.ok(lstatSync(join(dest, 'node_modules/dangling')).isSymbolicLink(), 'broken symlink is preserved');
  assert.equal(readlinkSync(join(dest, 'node_modules/dangling')), 'missing-target');
  assert.equal(existsSync(join(dest, 'node_modules/.vite')), false);
});

test('retargetBinShims updates shims across direct, pnpm store, and nested scoped node_modules', (t) => {
  const { repo } = makeRepo(t);
  const paths = [
    'node_modules/.bin/root-tool',
    'node_modules/.pnpm/node_modules/.bin/hoisted-tool',
    'node_modules/.pnpm/dep@1.0.0/node_modules/.bin/store-tool',
    'node_modules/pkg/node_modules/.bin/nested-tool',
    'node_modules/@scope/lib/node_modules/.bin/scoped-tool',
  ];
  for (const rel of paths) {
    put(repo, rel, `#!/bin/sh\nNODE_PATH="${repo}/node_modules/.pnpm"\n`);
    chmodSync(join(repo, rel), 0o755);
  }

  const dest = add(repo, 'shims', { install: false });

  for (const rel of paths) {
    assert.equal(
      readFileSync(join(dest, rel), 'utf8'),
      `#!/bin/sh\nNODE_PATH="${dest}/node_modules/.pnpm"\n`,
      `${rel} points to worktree`,
    );
    assert.equal(
      readFileSync(join(repo, rel), 'utf8'),
      `#!/bin/sh\nNODE_PATH="${repo}/node_modules/.pnpm"\n`,
      `${rel} in main is untouched`,
    );
  }
});

test('parallel cp handles large node_modules splits in copy and hardlink modes', (t) => {
  const { repo } = makeRepo(t);
  for (let i = 0; i < 24; i++) {
    put(repo, `node_modules/pkg-${i}/index.js`, `pkg-${i}`);
  }
  symlinkSync('../packages/a', join(repo, 'node_modules/workspace-a'));

  const copied = add(repo, 'big-copy', { install: false, canClone: () => false });
  assert.equal(readFileSync(join(copied, 'node_modules/pkg-23/index.js'), 'utf8'), 'pkg-23');
  assert.ok(lstatSync(join(copied, 'node_modules/workspace-a')).isSymbolicLink());
  assert.equal(existsSync(join(copied, 'node_modules/.vite')), false);

  put(repo, 'lazarus.json', '{ "hardlink": true }');
  const linked = add(repo, 'big-link', { install: false, canClone: () => false });
  assert.equal(
    statSync(join(linked, 'node_modules/pkg-23/index.js')).ino,
    statSync(join(repo, 'node_modules/pkg-23/index.js')).ino,
  );
  assert.ok(lstatSync(join(linked, 'node_modules/workspace-a')).isSymbolicLink());
});

test('rm detaches large node_modules and restores it if the worktree is dirty', async (t) => {
  const { root, repo } = makeRepo(t);
  for (let i = 0; i < 24; i++) {
    put(repo, `node_modules/pkg-${i}/index.js`, `pkg-${i}`);
  }
  const dest = add(repo, 'big-rm', { install: false });

  // Dirty the worktree: remove must refuse and keep node_modules intact.
  put(dest, 'package.json', '{"name":"dirty"}');
  await assert.rejects(remove(repo, 'big-rm'), /modified or untracked files/);
  assert.equal(readFileSync(join(dest, 'node_modules/pkg-23/index.js'), 'utf8'), 'pkg-23');

  // With --force, worktree is removed immediately and background trash cleans up.
  await remove(repo, 'big-rm', { force: true });
  assert.equal(existsSync(dest), false);
  await waitFor(
    () => !readdirSync(root).some((name) => name.startsWith('.lazarus-trash-')),
    'background trash cleanup',
  );
});

test('rm stops a shell-wrapped lazarus dev server and run cleans up signal listeners', async (t) => {
  const { repo } = makeRepo(t);
  const dest = add(repo, 'dev-stop', { install: false });
  const expected = await useFreePort(repo, {
    dev: `FOO=1 node -e 'require("node:http").createServer((_, res) => res.end("ok")).listen(process.env.PORT, "127.0.0.1")' && true`,
  });

  // Verify programmatic run() removes its signal listeners on exit.
  const before = process.listenerCount('SIGTERM');
  assert.equal(await run(dest, ['node', '-e', 'process.exit(0)']), 0);
  assert.equal(process.listenerCount('SIGTERM'), before);

  // Start via `lazarus dev` (shell: true) and verify `lazarus rm` kills the whole group.
  const server = spawn('node', [BIN, 'dev'], { cwd: dest, stdio: 'ignore' });
  t.after(() => server.kill());
  const exited = new Promise((done) => server.once('exit', done));
  await waitFor(async () => (await list(repo)).find((tree) => tree.branch === 'dev-stop')?.up, 'dev server');

  await remove(repo, 'dev-stop');
  await exited;
  const probe = createServer().listen(expected, '127.0.0.1');
  await new Promise((done, fail) => probe.once('listening', done).once('error', fail));
  probe.close();
});

test('sharedPaths ignores large uncollapsed directories with gitignore negation rules', (t) => {
  const { repo } = makeRepo(t);
  put(repo, '.gitignore', 'node_modules\n.env*\ndist/*\n!dist/.gitkeep\n');
  put(repo, 'dist/.gitkeep', '');
  git(repo, 'add', '.gitignore', 'dist/.gitkeep');
  git(repo, 'commit', '-q', '-m', 'negated dist');
  for (let i = 0; i < 50; i++) {
    put(repo, `dist/chunk-${i}.js`, 'built');
  }

  const dest = add(repo, 'negated', { install: false });
  assert.equal(existsSync(join(dest, 'dist/chunk-0.js')), false);
  assert.equal(readFileSync(join(dest, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(readFileSync(join(dest, 'node_modules/pkg/cli.js'), 'utf8'), 'original');
});
