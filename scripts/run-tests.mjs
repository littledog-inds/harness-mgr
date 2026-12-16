#!/usr/bin/env node
// Wrapper for `npm test` that honors `HM_TEST_CONCURRENCY` while forwarding all CLI args (#1142).

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';

export function buildTestRunnerArgs(userArgs = [], env = process.env) {
  return appendTestConcurrencyArg(['--test', ...userArgs], env);
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  const args = buildTestRunnerArgs(process.argv.slice(2), process.env);
  const res = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    shell: false,
  });
  if (res.error) {
    console.error(`[test] failed to spawn node --test: ${res.error.message}`);
    process.exit(1);
  }
  if (res.signal) {
    try {
      process.kill(process.pid, res.signal);
    } catch {
      process.exit(1);
    }
  }
  process.exit(res.status ?? 1);
}
