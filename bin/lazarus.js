#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { add, dev, doctor, hydrate, init, list, port, remove, run } from '../lib/lazarus.js';
import { gc, usage } from '../lib/storage.js';
import { history, status } from '../lib/report.js';

const USAGE = `Usage:
  lazarus init
      Add setup and report actions to this checkout's t3.json.

  lazarus status
      Show the latest Lazarus result for each worktree.

  lazarus history
      Show recent setup runs and estimates for the last seven days.

  lazarus doctor
      Check the stack, dependencies and copy-on-write support.

  lazarus usage
      Estimate dependency and build data shared across this repo's worktrees.

  lazarus gc [--apply]
      Preview ignored tool caches unused for 14 days. Only --apply removes them.

  lazarus add <branch> [path] [--base <ref>] [--no-install]
      Create a worktree for <branch> and clone node_modules and .env files
      into it from the main checkout. Default path: ../<repo>-<branch>.

  lazarus list
      Show every worktree with its branch, port, and whether its server is up.

  lazarus rm <branch|path> [--force]
      Stop the worktree's lazarus servers, remove it, and delete its branch if
      merged. --force also discards uncommitted changes.

  lazarus dev
      Run the "dev" command from lazarus.json on this worktree's port.

  lazarus run -- <command...>
      Run <command> with PORT set to this worktree's port. @port and
      @port+1 through @port+9 in the command are replaced too.
      Example: lazarus run -- pnpm dev --port @port --strictPort

  lazarus port
      Print this worktree's first port. It owns that port and the next 9.

  lazarus hydrate [--no-install | --t3]
      Do the clone step for the existing worktree you are in.
      --t3 only clones matching dependencies. No secrets, extra paths or installs.

Ports start at 3000 for the main checkout, 3010 for the first worktree, and so
on. Settings live in lazarus.json in the main checkout:
  { "port": 5173, "dev": "pnpm dev --port @port", "clone": ["data"] }`;

function printList(trees) {
  const rows = trees.map((tree) => [
    tree.current ? '*' : ' ',
    tree.branch ?? '(detached)',
    tree.port === null ? '-' : String(tree.port),
    tree.up ? 'up' : '-',
    tree.path,
  ]);
  const table = [[' ', 'BRANCH', 'PORT', 'SERVER', 'PATH'], ...rows];
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  for (const row of table) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd());
  }
}

try {
  const [first, ...rest] = process.argv.slice(2);
  const cwd = process.cwd();
  if (first === 'run') {
    const command = rest[0] === '--' ? rest.slice(1) : rest;
    process.exitCode = await run(cwd, command, { log: console.error });
  } else {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        'no-install': { type: 'boolean' },
        t3: { type: 'boolean' },
        apply: { type: 'boolean' },
        force: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    const [command, name, path] = positionals;
    const options = { install: !values['no-install'], log: console.log };

    if (values.help) {
      console.log(USAGE);
    } else if (values.t3 && command !== 'hydrate') {
      throw new Error('--t3 is only for hydrate.');
    } else if (values.apply && command !== 'gc') {
      throw new Error('--apply is only for gc.');
    } else if (command === 'gc') {
      if (name || values.force || values.base || values['no-install']) throw new Error('Usage: lazarus gc [--apply]');
      gc(cwd, values.apply, console.log);
    } else if (command === 'usage') {
      usage(cwd, console.log);
    } else if (command === 'status') {
      status(cwd, console.log);
    } else if (command === 'history') {
      history(cwd, console.log);
    } else if (command === 'init') {
      console.log(init(cwd));
    } else if (command === 'doctor') {
      console.log(doctor(cwd));
    } else if (command === 'add' && name) {
      const dest = add(cwd, name, { path, base: values.base, ...options });
      console.log(`ready   ${dest}`);
    } else if (command === 'list') {
      printList(await list(cwd));
    } else if (command === 'rm' && name) {
      await remove(cwd, name, { force: values.force, log: console.log });
    } else if (command === 'dev') {
      process.exitCode = await dev(cwd, { log: console.error });
    } else if (command === 'hydrate') {
      hydrate(cwd, { ...options, t3: values.t3 });
    } else if (command === 'port') {
      console.log(port(cwd));
    } else {
      console.error(USAGE);
      process.exitCode = 2;
    }
  }
} catch (error) {
  console.error(error.stderr?.toString().trim() || error.message);
  process.exitCode = 1;
}
