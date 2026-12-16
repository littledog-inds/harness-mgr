#!/usr/bin/env node
// Nightly live upstream drift monitor (#724). Checks every catalog latestSource, npm package,
// GitHub repo and skill selector against live upstream APIs. Optional Jev release-note relevance
// classification (#1123): set HM_DRIFT_JEV_MODE=shadow|filter|off (default: off) + TYPESAFE_API_KEY.
// Usage:
//   node scripts/qa-upstream-drift.mjs [--json] [--issue] [--delay-ms N] [--no-node-dist]
// Exit 0: no drift. Exit 1: drift found. Exit 2: bad usage. Transient API trouble never fails the run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESS_CATALOG } from '../src/catalog.js';
import { evaluateDoctorRuleFreshness } from '../src/doctor/rule-quality.js';
import { collectTargets, createHttp, runChecks, resolveDriftJevMode, DEFAULT_DELAY_MS, TYPESAFE_API_KEY_ENV } from './lib/upstream-drift.mjs';
import { syncIssue } from './lib/upstream-drift-issue.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const opts = { json: false, issue: false, delayMs: DEFAULT_DELAY_MS, nodeDist: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--issue') opts.issue = true;
    else if (a === '--no-node-dist') opts.nodeDist = false;
    else if (a === '--delay-ms') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 10_000) throw new Error('--delay-ms needs an integer from 0 to 10000');
      opts.delayMs = n;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.issue && !opts.nodeDist) throw new Error('--issue cannot be combined with --no-node-dist: a skipped check would hide recovery');
  return opts;
}

/** Run the monitor. Returns the exit code. */
export async function main(argv = process.argv.slice(2), { env = process.env, fetchImpl = fetch, out = console.log, err = console.error, registry, harnesses = HARNESS_CATALOG, now, maxRuleAgeDays, jevTimeoutMs, jevEndpoint } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { err(`[upstream-drift] ${e.message}`); return 2; }
  const reg = registry ?? JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  const githubToken = env.GITHUB_TOKEN || env.GH_TOKEN || null;
  const jevMode = resolveDriftJevMode(env);
  const typesafeApiKey = typeof env[TYPESAFE_API_KEY_ENV] === 'string' ? env[TYPESAFE_API_KEY_ENV] : '';
  const http = createHttp({ fetchImpl, delayMs: opts.delayMs, githubToken });
  const targets = collectTargets({ registry: reg, harnesses });
  const result = await runChecks({
    targets,
    http,
    nodeDist: opts.nodeDist,
    log: opts.json ? () => {} : out,
    jevMode,
    typesafeApiKey,
    fetchImpl,
    ...(jevTimeoutMs !== undefined ? { jevTimeoutMs } : {}),
    ...(jevEndpoint !== undefined ? { jevEndpoint } : {}),
  });
  const doctorRuleFreshness = evaluateDoctorRuleFreshness({
    ...(now !== undefined ? { now } : {}),
    ...(maxRuleAgeDays !== undefined ? { maxAgeDays: maxRuleAgeDays } : {}),
  });
  result.doctorRuleFreshness = doctorRuleFreshness;
  for (const stale of doctorRuleFreshness.staleRules) {
    result.findings.push({
      kind: 'doctor-rule-stale',
      subject: stale.ruleId,
      ids: [stale.ruleId],
      detail: `Doctor rule verifiedAt ${stale.verifiedAt} is ${stale.ageDays}d old (>${doctorRuleFreshness.maxAgeDays}d cadence; re-audit ${stale.basis}: ${stale.source})`,
    });
  }
  for (const inv of doctorRuleFreshness.invalidRules) {
    result.findings.push({
      kind: 'doctor-rule-invalid-date',
      subject: inv.ruleId,
      ids: [inv.ruleId],
      detail: inv.reason,
    });
  }
  if (opts.issue) {
    try { await syncIssue({ result, env, fetchImpl, log: opts.json ? () => {} : out }); } catch (e) { err(`[upstream-drift] ${e.message}`); return 1; }
  }
  if (opts.json) out(JSON.stringify(result, null, 2));
  else {
    for (const f of result.findings) {
      const rel = f.relevance
        ? ` [jev: ${f.relevance.status === 'ok' && f.relevance.label ? `${f.relevance.label} ${f.relevance.confidence?.toFixed(2) ?? 'n/a'}` : `fail-open:${f.relevance.reason}`}]`
        : '';
      out(`DRIFT ${f.kind} ${f.subject} (${f.ids.join(', ')}): ${f.detail}${rel}`);
    }
    if (result.jev) {
      out(`[upstream-drift] jev (${result.jev.mode}): ${result.jev.evaluated} evaluated, ${result.jev.relevant} relevant, ${result.jev.suppressed} suppressed, ${result.jev.wouldSuppress} would-suppress, ${result.jev.failOpen} fail-open`);
    }
    out(`[upstream-drift] ${result.checked} sources, ${result.findings.length} finding(s), ${result.inconclusive.length} inconclusive`);
  }
  return result.findings.length ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code; });
}
