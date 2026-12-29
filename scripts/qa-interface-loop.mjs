// Run under launchd on the Mac Studio. Never check out a new revision over an
// operator's branch. Each run owns its detached checkout and private reports.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export function due(previous, sha, now) {
  return !previous || previous.sha !== sha || now - previous.start >= 2 * 60 * 60 * 1000;
}

function git(...args) {
  return execFileSync('git', args, { shell: false, encoding: 'utf8', timeout: 90000, stdio: ['ignore','pipe','pipe'] }).trim();
}

export async function runRevision(sha, signal) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid commit');
  const base = fs.mkdtempSync(path.join(os.homedir(), 'src', 'hm-interface-'));
  const checkout = path.join(base, 'checkout');
  git('worktree', 'add', '--detach', checkout, sha);
  try {
    const child = spawn(process.execPath, [path.join(checkout, 'scripts', 'qa-interface-sweep.mjs')],
      { cwd: base, stdio: 'inherit', shell: false });
    const stop = () => child.kill('SIGTERM');
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) stop();
      const [code] = await once(child, 'close');
      if (!signal.aborted && code !== 0) console.error('Interface sweep failed for ' + sha);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  } finally {
    git('worktree', 'remove', checkout);
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const { signal } = controller;
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => controller.abort());
  let previous;
  while (!signal.aborted) {
    try {
      git('fetch', '--no-tags', 'origin', 'main');
      const sha = git('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
      const start = Date.now();
      if (due(previous, sha, start)) {
        previous = { sha, start };
        await runRevision(sha, signal);
      }
    } catch {
      console.error('Interface loop could not fetch, run or remove its checkout.');
    }
    try {
      await delay(60000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
