#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BASELINE_FILENAME,
  buildBaseline,
  collectMetrics,
  loadBaseline,
  lowerBaseline,
  writeBaselineAtomic,
} from './lib/size-ratchet.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function runSizeRatchetCli(argv, root = ROOT, out = console) {
  const mode = argv[0];
  if (argv.length !== 1 || !['--init', '--update'].includes(mode)) {
    out.error('Usage: node scripts/size-ratchet.mjs --init | --update');
    return 2;
  }
  const baselinePath = path.join(root, BASELINE_FILENAME);
  const metrics = collectMetrics(root);
  if (mode === '--init') {
    if (fs.existsSync(baselinePath)) {
      out.error(`${BASELINE_FILENAME} already exists. Use --update to lower it.`);
      return 1;
    }
    writeBaselineAtomic(baselinePath, buildBaseline(metrics));
    out.log(`Created ${BASELINE_FILENAME}.`);
    return 0;
  }
  const { baseline, error } = loadBaseline(baselinePath);
  if (error || !baseline) {
    out.error(error ?? `${BASELINE_FILENAME} is missing. Run with --init first.`);
    return 1;
  }
  writeBaselineAtomic(baselinePath, lowerBaseline(metrics, baseline));
  out.log(`Lowered ${BASELINE_FILENAME} (entries only shrink or are removed).`);
  return 0;
}

if (process.argv[1] && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url))) {
  process.exit(runSizeRatchetCli(process.argv.slice(2)));
}
