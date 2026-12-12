import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const JOURNAL = 'lazarus-history.jsonl';
const outcomes = ['cloned', 'skipped', 'failed', 'copied', 'linked', 'installed', 'unfinished'];

// Git can reuse a worktree name and path after removal.
export function identity(path) {
  if (!path) return null;
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

function journal(file, flags, use) {
  const fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Lazarus history file.');
    return use(fd, stat.size);
  } finally {
    closeSync(fd);
  }
}

function append(file, entry) {
  journal(file, constants.O_APPEND | constants.O_CREAT | constants.O_RDWR, (fd, size) => {
    // Keep a truncated tail from swallowing the next writer's record.
    const last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    const prefix = size && last[0] !== 10 ? '\n' : '';
    writeFileSync(fd, prefix + JSON.stringify(entry) + '\n');
  });
}

// Store fixed reasons only. Installer output and exception messages may contain credentials.
export function trackSetup(info, source, setup) {
  const started = performance.now();
  const file = join(info.shared, JOURNAL);
  const run = {
    id: randomUUID(), at: Date.now(), worktree: basename(info.topLevel), source,
    result: 'unfinished', reason: 'no completion recorded', folders: [],
  };
  let recording = false;
  try {
    run.tree = identity(info.gitDir);
    if (!run.tree) throw new Error('Missing worktree identity');
    append(file, run);
    recording = true;
  } catch {
    console.error('Lazarus could not start recording this run.');
  }

  run.result = 'skipped';
  run.reason = 'no dependency folders';
  run.phase = 'checking the checkout';
  try {
    setup(run);
  } catch (error) {
    run.result = 'failed';
    const code = /^E[A-Z0-9_]{1,30}$/.test(error?.code) ? ' ' + error.code : '';
    run.reason = run.phase + code;
    throw error;
  } finally {
    run.ms = Math.round(performance.now() - started);
    if (recording) {
      delete run.phase;
      try {
        append(file, run);
      } catch {
        console.error('Lazarus could not record the setup result.');
      }
    }
  }
  return run;
}

export function readHistory(shared) {
  const file = join(shared, JOURNAL);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Lazarus history file.');
  const runs = new Map();
  let invalid = 0;
  const contents = journal(file, constants.O_RDONLY, (fd) => readFileSync(fd, 'utf8'));
  for (const line of contents.split('\n')) {
    if (!line) continue;
    try {
      const run = JSON.parse(line);
      if (typeof run?.id !== 'string' || typeof run.tree !== 'string' ||
          !Number.isSafeInteger(run.at) || run.at < 0 || run.at > 8640000000000000 ||
          ![run.worktree, run.source, run.reason].every((s) => typeof s === 'string') ||
          !outcomes.includes(run.result) || !Array.isArray(run.folders) ||
          (run.bytes != null && (!Number.isSafeInteger(run.bytes) || run.bytes < 0)) ||
          !run.folders.every((id) => id === null || typeof id === 'string') ||
          ((run.result !== 'unfinished' || run.ms !== undefined) && (!Number.isSafeInteger(run.ms) || run.ms < 0))) {
        invalid++;
        continue;
      }
      runs.set(run.id, run);
    } catch {
      invalid++;
    }
  }
  if (invalid) console.error(`Ignored ${invalid} invalid Lazarus history entries.`);
  return [...runs.values()].reverse().sort((a, b) => b.at - a.at);
}
