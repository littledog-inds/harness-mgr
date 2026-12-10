#!/usr/bin/env node
// Emit `types/*.d.ts` for the public entrypoints with an external `tsc` (zero dependencies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildExternalEnv } from './external-tool.mjs';
import { resolveTscCommand } from './typecheck.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// `types.d.ts` is emitted because the public JSDoc imports its typedefs from `src/types.js`.
export const API_DTS_FILES = Object.freeze(['api.d.ts', 'json-contracts.d.ts', 'types.d.ts']);

/** Emit the declarations into a temporary directory and return `{ fileName: text }`. */
export function emitApiTypes(tsc = resolveTscCommand(REPO_ROOT)) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-api-dts-'));
  try {
    const res = spawnSync(
      tsc.command,
      [...tsc.prefixArgs, '-p', 'jsconfig.api-dts.json', '--outDir', outDir],
      { cwd: REPO_ROOT, env: buildExternalEnv(REPO_ROOT), encoding: 'utf8', shell: false, timeout: 120_000 }
    );
    if (res.status !== 0) {
      throw new Error(`tsc failed: ${(res.stdout || res.stderr || res.error?.message || '').trim()}`);
    }
    return Object.fromEntries(
      API_DTS_FILES.map((name) => [
        name,
        fs.readFileSync(path.join(outDir, name), 'utf8').replace(/\r\n/g, '\n'),
      ])
    );
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function main(argv) {
  const check = argv.includes('--check');
  const unknown = argv.filter((a) => a !== '--check');
  if (unknown.length) {
    console.error(`Unknown argument "${unknown[0]}". Usage: node scripts/generate-api-types.mjs [--check]`);
    return 2;
  }
  const tsc = resolveTscCommand(REPO_ROOT);
  if (!tsc.found) {
    const required = process.env.HM_REQUIRE_TSC === '1';
    const msg = "[api-types] tsc not found on PATH; install with 'npm i -g typescript'";
    if (check && !required) {
      console.log(`${msg} (SKIP)`);
      return 0;
    }
    console.error(msg);
    return 1;
  }
  const emitted = emitApiTypes(tsc);
  const stale = [];
  for (const [name, text] of Object.entries(emitted)) {
    const target = path.join(REPO_ROOT, 'types', name);
    if (!check) {
      fs.writeFileSync(target, text);
    } else if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== text) {
      stale.push(`types/${name}`);
    }
  }
  if (stale.length) {
    console.error(`[api-types] stale: ${stale.join(', ')}. Run "npm run api:generate".`);
    return 1;
  }
  console.log(`[api-types] ${check ? 'up to date' : 'generated'} (${API_DTS_FILES.length} files)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
