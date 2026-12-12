import { spawnSync } from 'node:child_process';
import { gitDirOf, repoInfo, worktrees } from './lazarus.js';
import { identity, readHistory } from './history.js';
import { dependencySizes, size } from './storage.js';

const WEEK = 7 * 24 * 60 * 60 * 1000;
const shares = (run) => run.result === 'cloned' || run.result === 'linked';
const clean = (text) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
const duration = (ms) => ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;

function describe(run) {
  const time = new Date(run.at).toISOString().replace(/\.\d+Z$/, 'Z');
  const elapsed = run.result === 'unfinished' ? '' : ' ' + duration(run.ms);
  return clean(`${time}  ${run.source}  ${run.result}${elapsed}  ${run.reason}`);
}

export function status(cwd, log) {
  const { shared, topLevel } = repoInfo(cwd);
  const runs = readHistory(shared);
  log('Lazarus worktrees (* current)');
  for (const { path, branch } of worktrees(cwd)) {
    const tree = identity(gitDirOf(path));
    const latest = runs.find((run) => run.tree === tree);
    const reuse = runs.find((run) => run.tree === tree && shares(run));
    log(clean(`${path === topLevel ? '*' : ' '} ${branch ?? '(detached)'}  ${path}`));
    log('    ' + (latest ? describe(latest) : 'no recorded run'));
    if (reuse && reuse !== latest) log('    Last reuse  ' + describe(reuse));
  }
}

export function history(cwd, log) {
  const { shared, main } = repoInfo(cwd);
  const runs = readHistory(shared);
  if (!runs.length) return log('No recorded Lazarus runs in this repository.');
  const now = Date.now();
  const week = runs.filter((run) => run.at >= now - WEEK && run.at <= now);
  const recent = runs.slice(0, 20);
  const reused = week.filter(shares);
  let sizes = new Map();
  try {
    sizes = dependencySizes(main, [...reused, ...recent.filter(shares)]);
  } catch {
    log('Could not measure the main checkout. Size estimates are unavailable.');
  }
  function bytes(run) {
    if (!run.folders.length || !run.folders.every((id) => sizes.has(id))) return null;
    return run.folders.reduce((sum, id) => sum + sizes.get(id), 0);
  }
  log('Lazarus history (UTC, newest first)');
  for (const run of recent) {
    const amount = bytes(run);
    const estimate = shares(run) ? (amount === null ? '  size unavailable' : `  ~${size(amount)}`) : '';
    log(`${clean(run.worktree)}  ${describe(run)}${estimate}`);
  }
  const counts = new Map();
  for (const run of week) counts.set(run.result, (counts.get(run.result) ?? 0) + 1);
  const outcomes = [...counts].map(([result, count]) => `${count} ${result}`).join(', ');
  const elapsed = week.reduce((sum, run) => sum + (run.ms ?? 0), 0);
  const t3 = week.filter((run) => run.source === 'T3').length;
  log(`Last 7 days | ${week.length} ${week.length === 1 ? 'run' : 'runs'} (${t3} T3) | ${duration(elapsed)} recorded setup time`);
  if (outcomes) log(outcomes);
  const measured = reused.map(bytes).filter(Number.isFinite);
  const total = measured.reduce((sum, n) => sum + n, 0);
  const missing = reused.length - measured.length;
  log(`Estimated data avoided vs full copies   ${missing && !measured.length ? 'unavailable' : size(total)}` +
    (missing ? ` (${missing} unmeasured)` : ''));
  log('Estimates use current source sizes and include removed worktrees. Use lazarus usage for live sharing.');
  const full = reused.filter((run) => run.full === true);
  if (!full.length) return log('No full dependency sets reused this week.');
  const config = spawnSync('git', ['config', '--local', '--get', 'lazarus.installMs'], { cwd, encoding: 'utf8' });
  const baseline = Number(config.stdout);
  if (config.status !== 0 || !Number.isSafeInteger(baseline) || baseline <= 0) {
    return log('Time saved unknown. Set a measured install time with git config --local lazarus.installMs <milliseconds>.');
  }
  const delta = full.reduce((sum, run) => sum + baseline - run.ms, 0);
  const comparison = full.length === 1 ? '1 install' : `${full.length} installs`;
  log(`Estimated time ${delta < 0 ? 'lost' : 'saved'}   ${duration(Math.abs(delta))} vs ${comparison} at ${duration(baseline)}`);
}
