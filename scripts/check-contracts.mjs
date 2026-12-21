#!/usr/bin/env node
/**
 * Cross-release contract compatibility checker and baseline freezer (Issue #653).
 *
 * Usage:
 *   node scripts/check-contracts.mjs [--json] [--baselines-dir <dir>] [--version <semver>] [--root <dir>]
 *   node scripts/check-contracts.mjs --freeze [--force] [--out <file>] [--version <semver>] [--root <dir>]
 *
 * Exits 0 when all same-major frozen baselines are backwards-compatible (additive changes allowed),
 * exits 1 on backwards-incompatible removals/renames/type changes or corrupt baselines,
 * exits 2 on invalid CLI arguments.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import {
  buildContractSnapshot,
  checkContractBaselines,
  checkLiveSchemaConsistency,
  parseSemver,
  stringifyCanonicalJson,
} from './lib/contract-baselines.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Parse CLI arguments for `scripts/check-contracts.mjs`.
 *
 * @param {string[]} argv
 */
function parseCliOptions(argv) {
  let json = false;
  let freeze = false;
  let force = false;
  let root = REPO_ROOT;
  /** @type {string | undefined} */
  let baselinesDir;
  /** @type {string | undefined} */
  let versionOverride;
  /** @type {string | undefined} */
  let outFile;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--freeze') {
      freeze = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--root' && argv[i + 1]) {
      root = path.resolve(argv[++i]);
    } else if (arg === '--baselines-dir' && argv[i + 1]) {
      baselinesDir = path.resolve(argv[++i]);
    } else if (arg === '--version' && argv[i + 1]) {
      versionOverride = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      outFile = path.resolve(argv[++i]);
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else {
      return { error: `Unknown argument "${arg}"` };
    }
  }
  if (versionOverride && !parseSemver(versionOverride)) {
    return { error: `Invalid --version "${versionOverride}" (expected X.Y.Z)` };
  }
  return { help: false, error: null, json, freeze, force, root, baselinesDir, versionOverride, outFile };
}

/**
 * CLI entrypoint.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliOptions(argv);
  if (opts.help) {
    process.stdout.write(
      'Usage: node scripts/check-contracts.mjs [--json] [--baselines-dir <dir>] [--version <semver>] [--root <dir>]\n' +
        '       node scripts/check-contracts.mjs --freeze [--out <file>] [--version <semver>] [--root <dir>]\n'
    );
    return 0;
  }
  if (opts.error) {
    process.stderr.write(`[contracts] ${opts.error}\n`);
    return 2;
  }

  if (opts.freeze) {
    const consistency = await checkLiveSchemaConsistency(opts.root);
    if (!consistency.ok) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ok: false, consistencyErrors: consistency.errors })}\n`);
      } else {
        process.stderr.write(`[contracts] refusing to freeze incomplete schemas (${consistency.errors.length} error(s)):\n`);
        for (const err of consistency.errors) process.stderr.write(`  - ${err}\n`);
      }
      return 1;
    }
    const snapshot = await buildContractSnapshot({
      repoRoot: opts.root,
      versionOverride: opts.versionOverride,
    });
    const targetDir = opts.baselinesDir || path.join(opts.root, 'scripts', 'contracts');
    const targetFile = opts.outFile || path.join(targetDir, `v${snapshot.version}.json`);
    const nextJson = stringifyCanonicalJson(snapshot);
    const rel = path.relative(opts.root, targetFile).split(path.sep).join('/');
    if (fs.existsSync(targetFile)) {
      const existing = fs.readFileSync(targetFile, 'utf8').replace(/\r\n/g, '\n');
      if (existing === nextJson) {
        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, unchanged: true, version: snapshot.version, file: rel })}\n`);
        } else {
          process.stdout.write(`[contracts] frozen baseline v${snapshot.version} is already up to date (${rel})\n`);
        }
        return 0;
      }
      if (!opts.force) {
        const msg =
          `Refusing to overwrite existing frozen baseline ${rel} (v${snapshot.version}); ` +
          'bump package.json version for a new release baseline or pass --force explicitly.';
        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ ok: false, error: msg, version: snapshot.version, file: rel })}\n`);
        } else {
          process.stderr.write(`[contracts] ${msg}\n`);
        }
        return 1;
      }
    }
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    try {
      // Exclusive creation (`expectedHash: null`) prevents concurrent freezes from silently overwriting each other.
      writeFileAtomic(targetFile, nextJson, { mode: 0o644, ...(opts.force ? {} : { expectedHash: null }) });
    } catch (err) {
      const msg =
        `Refusing to overwrite existing frozen baseline ${rel} (v${snapshot.version}): ` +
        (err instanceof Error ? err.message : String(err));
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg, version: snapshot.version, file: rel })}\n`);
      } else {
        process.stderr.write(`[contracts] ${msg}\n`);
      }
      return 1;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, version: snapshot.version, file: rel })}\n`);
    } else {
      process.stdout.write(`[contracts] frozen baseline v${snapshot.version} -> ${rel}\n`);
    }
    return 0;
  }

  const report = await checkContractBaselines({
    repoRoot: opts.root,
    baselinesDir: opts.baselinesDir,
    versionOverride: opts.versionOverride,
  });

  if (opts.json) {
    const { current: _omitted, ...summary } = report;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  if (report.consistencyErrors.length > 0) {
    process.stderr.write(`[contracts] live schema consistency errors (${report.consistencyErrors.length}):\n`);
    for (const err of report.consistencyErrors) {
      process.stderr.write(`  - ${err}\n`);
    }
  }
  if (report.baselineLoadErrors.length > 0) {
    process.stderr.write(`[contracts] baseline load errors (${report.baselineLoadErrors.length}):\n`);
    for (const err of report.baselineLoadErrors) {
      process.stderr.write(`  - ${err}\n`);
    }
  }
  for (const res of report.results) {
    if (res.breaking.length > 0) {
      process.stderr.write(
        `[contracts] BREAKING changes against ${res.file} (${res.breaking.length}) for v${res.currentVersion}:\n`
      );
      for (const b of res.breaking) {
        process.stderr.write(`  - [${b.surface}] ${b.path}: ${b.reason}\n`);
      }
    }
  }

  if (!report.ok) {
    process.stderr.write(
      `[contracts] FAILED (${report.breakingCount} breaking change(s), ${report.consistencyErrors.length + report.baselineLoadErrors.length} error(s)).\n`
    );
    return 1;
  }

  process.stdout.write(
    `[contracts] compatible with ${report.checkedCount} same-major baseline(s) ` +
      (report.previewCount ? `and ${report.previewCount} release preview(s) ` : '') +
      `(${report.skippedCount} prior-major skipped, ${report.additiveCount} additive change(s), 0 breaking)\n`
  );
  return 0;
}

/**
 * Resolve `filePath` to its canonical real path so symlinked invocations (e.g. `/var` -> `/private/var`)
 * still match `import.meta.url`.
 *
 * @param {string} filePath
 * @returns {string}
 */
function safeRealpath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

if (process.argv[1] && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
