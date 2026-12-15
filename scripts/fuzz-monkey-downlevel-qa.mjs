#!/usr/bin/env node
// Continuous Fuzz Monkey downlevel QA runner (#680), inspired by Netflix's Chaos Monkey
// (https://netflix.github.io/chaosmonkey/), on top of the Fuzz Monkey lifecycle runner (#630).
//
// Each round takes a fresh seed and builds a brand-new sandbox from scratch: a random subset of
// harnesses (claude, codex, opencode, hermes, gemini, cursor, pi, ...) and ecosystem items (utilities,
// MCP servers, LSPs) installed at random outdated versions through fake package managers, drifted
// skill copies, user rules/hooks/MCP wiring, and a random package-manager profile (apt-only with no
// brew, winget-only, brew, npm-only, ...). It then walks batch (`hm update --all`) or one-at-a-time
// (`hm update <id>`, shuffled) updates mixed with status, discover, doctor, fix, skills sync, install,
// uninstall, backup, and undo (restore the latest snapshot), and checks after every step: the version
// really advanced to the target, the command is on PATH with no shadowed copy, user files and MCP
// wiring survived, and a #259 snapshot was recorded. The sandbox is destroyed at the end of every
// round, pass or fail, after a failing walk is shrunk into a replay tape. `--file-bugs` files
// deduplicated GitHub issues for the failures (see scripts/lib/bug-filer.mjs).
// Zero runtime dependencies; every child process runs with `shell: false`; the host is never changed.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_CATALOG } from '../src/catalog.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { CANARY, stopAllChildren } from './lib/fuzz-monkey-sandbox.mjs';
import { DEFAULT_MAX_ISSUES, DEFAULT_REPO, HARD_MAX_ISSUES, failureFingerprint, fileBugs, redactForIssue } from './lib/bug-filer.mjs';
import { destroyAllSandboxes } from './lib/downlevel-sandbox.mjs';
import { DEFAULT_STEPS, MAX_STEPS, PM_PROFILES, buildDownlevelPlan, planHash, poolsFromSources, validatePlan } from './lib/downlevel-plan.mjs';
import { STEP_COMMANDS, runDownlevelPlan } from './lib/downlevel-walk.mjs';
import { shrinkActions } from './lib/fuzz-remote-core.mjs';
import { LEDGER_SUITES, appendJsonlFile, buildLedgerRecord, normalizeInstallLayout, normalizeIssueRef, pkgManagersFromProfile } from './lib/fuzz-monkey-ledger.mjs';
import { parseSeed } from './lib/rng.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const TAPE_KIND = 'hm-downlevel-tape';
const MAX_ROUNDS = 100_000;
const ARTIFACTS = Object.freeze(['plan.json', 'tape.json', 'report.json', 'failures.json']);
// Distinct failures kept in memory for filing; a long infinite run counts the rest.
const MAX_KEPT_FAILURES = 200;

export const HELP = `Usage: node scripts/fuzz-monkey-downlevel-qa.mjs [options]

Seeds a throwaway sandbox with outdated harnesses, utilities, MCP servers, LSPs, and drifted skills,
walks random batch and one-at-a-time hm updates mixed with other hm commands, checks that every
update really happened, and destroys the sandbox. The host is never changed; the network is never used.

Options:
  --seed <n>             Seed of the first round (repeatable). Default: a fresh random seed per round.
  --rounds <n|infinite>  Rounds to run; "infinite" runs until interrupted. Default: 1 per seed, else 1.
  --steps <n>            Walk steps per round (1-${MAX_STEPS}). Default: ${DEFAULT_STEPS}.
  --profile <name>       Package-manager profile (${Object.keys(PM_PROFILES).join(', ')}).
  --platform-label <s>   Platform name used in bug fingerprints (default: the OS, e.g. linux).
  --replay <file>        Run the plan in a replay tape exactly.
  --plan-only            Print the plan of each seed; run nothing.
  --out <dir>            Write plan.json, report.json, tape.json, ledger.jsonl, and failures.json.
  --ledger-out <file>    Append redacted schema v1 JSONL ledger records to <file>.
  --suite <name>         Ledger suite label (${LEDGER_SUITES.join(', ')}). Default: update.
  --no-shrink            Do not shrink a failing walk.
  --keep                 Keep the sandbox of a single round and print its path.
  --file-bugs            File deduplicated GitHub issues for the failures (needs gh and a token).
  --dry-run-bugs         Print the issues --file-bugs would file; post nothing.
  --file-bugs-from <dir> File issues for every failures.json under <dir>; run no rounds.
  --filed-issues-out <f> Write JSON mapping of filed/linked GH issue numbers for ledger enrichment.
  --repo <owner/name>    Repository for --file-bugs. Default: ${DEFAULT_REPO}.
  --max-issues <n>       New issues per run (0-${HARD_MAX_ISSUES}). Default: ${DEFAULT_MAX_ISSUES}.
  --json                 Print one JSON summary on stdout.
  -h, --help             Show this help.

Exit codes: 0 every round passed, 1 a round failed, 2 usage error.
`;

/** @param {string[]} argv */
export function parseDownlevelArgs(argv) {
  const opts = { help: false, seeds: [], rounds: null, steps: DEFAULT_STEPS, profile: null, platformLabel: null, replay: null, planOnly: false, out: null, ledgerOut: null, suite: 'update', shrink: true, keep: false, fileBugs: false, dryRunBugs: false, fileBugsFrom: null, filedIssuesOut: null, repo: DEFAULT_REPO, maxIssues: DEFAULT_MAX_ISSUES, json: false };
  try {
    for (let i = 0; i < argv.length; i++) {
      const arg = String(argv[i]);
      const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      const take = () => {
        if (eq > 0) return arg.slice(eq + 1);
        const v = argv[++i];
        if (v === undefined || String(v).startsWith('--')) throw new Error(`${flag} needs a value`);
        return String(v);
      };
      const bare = (key) => {
        if (eq > 0) throw new Error(`${flag} takes no value`);
        opts[key] = true;
      };
      if (flag === '-h' || flag === '--help') opts.help = true;
      else if (flag === '--seed') {
        const s = parseSeed(take());
        if (s === null) throw new Error('--seed must be an integer from 0 to 4294967295');
        opts.seeds.push(s);
      } else if (flag === '--rounds') {
        const v = take();
        const n = Number(v);
        if (v === 'infinite') opts.rounds = Infinity;
        else if (/^\d+$/.test(v) && n >= 1 && n <= MAX_ROUNDS) opts.rounds = n;
        else throw new Error(`--rounds must be 1-${MAX_ROUNDS} or "infinite"`);
      } else if (flag === '--steps') {
        const n = Number(take());
        if (!Number.isInteger(n) || n < 1 || n > MAX_STEPS) throw new Error(`--steps must be an integer from 1 to ${MAX_STEPS}`);
        opts.steps = n;
      } else if (flag === '--profile') {
        const p = take();
        if (!Object.hasOwn(PM_PROFILES, p)) throw new Error(`--profile must be one of ${Object.keys(PM_PROFILES).join(', ')}`);
        opts.profile = p;
      } else if (flag === '--platform-label') {
        const p = take();
        if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(p)) throw new Error('--platform-label must be 1-31 lowercase letters, digits, - or _');
        opts.platformLabel = p;
      } else if (flag === '--max-issues') {
        const n = Number(take());
        if (!Number.isInteger(n) || n < 0 || n > HARD_MAX_ISSUES) throw new Error(`--max-issues must be an integer from 0 to ${HARD_MAX_ISSUES}`);
        opts.maxIssues = n;
      } else if (flag === '--repo') {
        const r = take();
        if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(r)) throw new Error('--repo must be <owner>/<name>');
        opts.repo = r;
      } else if (flag === '--replay') opts.replay = take();
      else if (flag === '--out') opts.out = take();
      else if (flag === '--ledger-out') opts.ledgerOut = take();
      else if (flag === '--suite') {
        const s = take();
        if (!['update', 'distro'].includes(s)) throw new Error('--suite must be update or distro');
        opts.suite = s;
      }
      else if (flag === '--file-bugs-from') opts.fileBugsFrom = take();
      else if (flag === '--filed-issues-out') opts.filedIssuesOut = take();
      else if (flag === '--no-shrink') {
        if (eq > 0) throw new Error(`${flag} takes no value`);
        opts.shrink = false;
      } else if (flag === '--keep') bare('keep');
      else if (flag === '--json') bare('json');
      else if (flag === '--plan-only') bare('planOnly');
      else if (flag === '--file-bugs') bare('fileBugs');
      else if (flag === '--dry-run-bugs') bare('dryRunBugs');
      else throw new Error(`Unknown option: ${arg.slice(0, 60)}`);
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  if (opts.replay && (opts.seeds.length || opts.rounds !== null)) return { ok: false, error: '--replay cannot be combined with --seed or --rounds' };
  if (opts.keep && (opts.rounds ?? 1) * Math.max(1, opts.seeds.length) > 1) return { ok: false, error: '--keep works with a single round only' };
  if (opts.planOnly && opts.rounds === Infinity) return { ok: false, error: '--plan-only cannot run infinite rounds' };
  if (opts.dryRunBugs) opts.fileBugs = true;
  return { ok: true, ...opts };
}

/** The item pools the planner draws from. */
export function loadPools() {
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
  return poolsFromSources(HARNESS_CATALOG, registry);
}

const hmVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** Seeds to run: the given ones, then fresh random ones (or the last given + 1, ...) up to `rounds`. */
export function* seedSequence({ seeds, rounds }, random = () => crypto.randomInt(0, 2 ** 32)) {
  const total = rounds ?? Math.max(1, seeds.length);
  for (let i = 0; i < total; i++) yield i < seeds.length ? seeds[i] : seeds.length ? (seeds[seeds.length - 1] + i - seeds.length + 1) >>> 0 : random();
}

/** Refuse an output folder that is a symlink, junction, or file: removals must stay inside --out. */
export function ownedDir(dir) {
  let st = null;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path.basename(dir)} in --out is not a plain directory`);
}

const writeJson = (dir, name, value) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  return file;
};

/** The same failure: invariant id, item, and command all match. */
export const sameViolation = (a, b) => a.id === b.id && (a.item || '') === (b.item || '') && (a.command || '') === (b.command || '');

/** Shrink a failing walk to the shortest one that still produces the same violation. */
export async function shrinkPlan(plan, violation, { run = runDownlevelPlan, maxTrials = 16 } = {}) {
  const stillFails = async (walk) => (await run({ ...plan, walk: walk.map((s, i) => ({ ...s, i })) })).violations.some((v) => sameViolation(v, violation));
  const walk = await shrinkActions(plan.walk, stillFails, { maxTrials });
  return { ...plan, walk: walk.map((s, i) => ({ ...s, i })) };
}

/** The issue-filer records for a failing round: one per violation, with the replay recipe. */
export function failureRecords({ plan, res, tape, platform, tapeFile }) {
  const label = (s) => [STEP_COMMANDS[s.action] || s.action, s.item].filter(Boolean).join(' ');
  const shrunkSteps = (tape?.plan?.walk || plan.walk).map(label);
  const fullSteps = plan.walk.slice(0, Math.max(...res.violations.map((v) => v.step), 0) + 1).map(label);
  const seedCmd = `node scripts/fuzz-monkey-downlevel-qa.mjs --seed ${plan.seed} --profile ${plan.env.profile} --steps ${plan.walk.length}`;
  const tapeCmd = tapeFile ? `node scripts/fuzz-monkey-downlevel-qa.mjs --replay ${path.basename(path.dirname(tapeFile))}/tape.json` : '';
  // The tape reproduces the first violation only; the others replay from the seed.
  const replayFor = (v) => (tapeCmd && tape && sameViolation(v, tape.violation) ? `${seedCmd}\n${tapeCmd}` : seedCmd);
  // failures.json is a CI artifact (public on a public repo): redacted like an issue body.
  return res.violations.map((v) => ({ id: v.id, kind: v.kind || 'item', item: v.item || '', command: v.command || '', detail: redactForIssue(v.detail || '', { secrets: [CANARY] }), platform, os: `${os.type()} ${os.arch()}`, node: process.version, hmVersion: plan.hmVersion, seed: plan.seed, profile: plan.env.profile, replay: replayFor(v), steps: tape && sameViolation(v, tape.violation) ? shrunkSteps : fullSteps }));
}

/**
 * Build a schema v1 ledger record for one completed downlevel round (passing or failing).
 *
 * @param {{ plan: any, res: any, durationMs: number, suite?: string }} info
 */
export function buildDownlevelLedgerRecord({ plan, res, durationMs, suite = 'update', platform = process.platform, replayFile = null }) {
  const env = plan.env || {};
  const profile = env.profile || 'npm-only';
  const runtimeProfile = env.runtimeProfile && env.runtimeProfile !== 'none' ? env.runtimeProfile : '';
  const envProfile = runtimeProfile ? `${profile}+${runtimeProfile}` : profile;
  const installed = [
    ...(Array.isArray(res?.seeded) ? res.seeded : []).map((s) => ({
      id: s.id,
      kind: s.kind || 'item',
      version: s.from || 'unknown',
      layout: normalizeInstallLayout({ pm: s.pm }),
    })),
    ...(Array.isArray(res?.installed) ? res.installed : []).map((s) => ({
      id: s.id,
      kind: s.kind || 'item',
      version: s.version || 'unknown',
      layout: normalizeInstallLayout({ pm: s.pm, layout: s.layout }),
    })),
    ...(Array.isArray(res?.foreignSeeded) ? res.foreignSeeded : []).map((f) => ({
      id: f.id,
      kind: f.kind || 'utility',
      version: f.from || 'unknown',
      layout: normalizeInstallLayout({ layout: f.layout, runtimeProfile }),
    })),
  ];
  const actions = (Array.isArray(res?.steps) ? res.steps : []).flatMap((st) => (
    Array.isArray(st.commands) && st.commands.length
      ? st.commands.map((c) => `hm ${Array.isArray(c.args) ? c.args.join(' ') : ''}`.trim())
      : [st.label].filter(Boolean)
  ));
  const errors = (Array.isArray(res?.violations) ? res.violations : []).map((v) => {
    const fp = failureFingerprint({
      id: v.id || 'unknown',
      kind: v.kind || 'item',
      command: v.command || '',
      detail: redactForIssue(v.detail || '', { secrets: [CANARY] }),
      platform,
    });
    return {
      step: Number.isInteger(v.step) ? v.step : -1,
      oracle: v.id || 'unknown',
      summary: v.detail || '',
      issue: null,
      fingerprint: fp.fingerprint,
    };
  });
  return buildLedgerRecord(
    {
      runner: 'downlevel',
      suite,
      seed: plan.seed,
      planHash: planHash(plan),
      profile,
      steps: plan.walk.length,
      replayFile: replayFile ? path.basename(replayFile) : null,
      machine: {
        os: process.platform,
        arch: process.arch,
        pkgManagers: pkgManagersFromProfile(profile, PM_PROFILES),
        envProfile,
        pathShape: env.sandboxPath || 'plain',
      },
      installed,
      actions,
      upgraded: Array.isArray(res?.upgraded) ? res.upgraded : [],
      outcome: res?.ok ? 'pass' : 'fail',
      errors,
      durationMs,
    },
    { secrets: [CANARY] }
  );
}

/**
 * Run the rounds (or the replay). Every round's sandbox is gone before the next one starts.
 *
 * @param {any} opts parsed options
 * @param {{ log?: (line: string) => void, run?: typeof runDownlevelPlan, shouldStop?: () => boolean, random?: () => number }} [deps]
 */
export async function runRounds(opts, { log = (l) => process.stdout.write(`${l}\n`), run = runDownlevelPlan, shouldStop = () => false, random } = {}) {
  const platform = opts.platformLabel || process.platform;
  const pools = opts.replay ? null : loadPools();
  const version = hmVersion();
  const summary = { rounds: 0, passed: 0, failed: 0, failureCount: 0, failures: [], results: [] };
  const kept = new Set();
  const ledgerTargets = [];
  if (opts.ledgerOut) ledgerTargets.push(path.resolve(opts.ledgerOut));
  if (opts.out) {
    const outLedger = path.join(path.resolve(opts.out), 'ledger.jsonl');
    if (!ledgerTargets.includes(outLedger)) ledgerTargets.push(outLedger);
  }
  if (opts.replay && ledgerTargets.length > 0) {
    const replayReal = fs.realpathSync(path.resolve(opts.replay));
    for (const target of ledgerTargets) {
      let targetReal = target;
      try { targetReal = fs.realpathSync(target); } catch { /* target may not exist yet */ }
      if (targetReal === replayReal) {
        throw new Error('--ledger-out cannot point to the --replay input file');
      }
    }
  }
  const emitLedger = (record) => {
    for (const target of ledgerTargets) appendJsonlFile(target, [record], { secrets: [CANARY], dedupe: false });
  };
  const plans = opts.replay ? [validatePlan(JSON.parse(fs.readFileSync(path.resolve(opts.replay), 'utf8')))] : seedSequence(opts, random);
  for (const item of plans) {
    if (shouldStop()) break;
    const plan = typeof item === 'number' ? buildDownlevelPlan({ seed: item, steps: opts.steps, pools, profile: opts.profile, hmVersion: version }) : item;
    const hash = planHash(plan);
    const dir = opts.out ? path.join(path.resolve(opts.out), `seed-${plan.seed}`) : null;
    if (dir) {
      ownedDir(dir);
      if (opts.replay && fs.existsSync(dir)) {
        const source = fs.realpathSync(opts.replay);
        if (ARTIFACTS.some((name) => path.join(fs.realpathSync(dir), name) === source)) {
          throw new Error('replay input overlaps the output artifacts; choose a separate --out directory');
        }
      }
    }
    log(`round ${summary.rounds + 1}: seed ${plan.seed}, plan ${hash.slice(0, 12)}, ${plan.updateMode} updates, profile ${plan.env.profile}, ${plan.walk.length} steps`);
    summary.rounds++;
    if (opts.planOnly) {
      if (dir) writeJson(dir, 'plan.json', { ...plan, hash });
      log(`  harnesses ${plan.harnesses.map((h) => `${h.id}@${h.from}`).join(', ')}; items ${plan.items.map((i) => `${i.id}@${i.from}`).join(', ') || 'none'}; skills ${plan.skills.map((s) => s.name).join(', ') || 'none'}`);
      log(`  walk: ${plan.walk.map((s) => [s.action, s.item].filter(Boolean).join(' ')).join(' -> ')}`);
      summary.passed++;
      summary.results.push({ seed: plan.seed, planHash: hash, ok: true, plan });
      continue;
    }
    // A rerun of a seed replaces its own old artifacts (a stale failures.json must never be filed);
    // anything else in the folder is left alone. Plan-only runs establish nothing, so they keep them.
    if (dir) for (const name of ARTIFACTS) fs.rmSync(path.join(dir, name), { force: true });
    const roundStarted = Date.now();
    let res;
    try {
      res = await run(plan, { keep: opts.keep, log: (l) => log(`  ${l}`) });
    } catch (err) {
      // A round that cannot even start must not hide the rest.
      res = { ok: false, steps: [], seeded: [], skipped: [], violations: [{ step: -1, action: 'runner', id: 'runner-error', kind: 'runner', item: '', command: 'runner', detail: redactForIssue(err?.message || err, { secrets: [CANARY], max: 300 }) }] };
      stopAllChildren();
    }
    emitLedger(buildDownlevelLedgerRecord({ plan, res, durationMs: res.durationMs ?? (Date.now() - roundStarted), suite: opts.suite || 'update', platform, replayFile: opts.replay }));
    const entry = { seed: plan.seed, planHash: hash, ok: res.ok, profile: plan.env.profile, updateMode: plan.updateMode, steps: res.steps.length, seeded: res.seeded, skipped: res.skipped, violations: res.violations };
    if (res.ok) summary.passed++;
    else {
      summary.failed++;
      const violation = res.violations[0];
      if (dir) writeJson(dir, 'plan.json', { ...plan, hash });
      const saveFailure = (body) => {
        const tape = { kind: TAPE_KIND, schema: plan.schema, seed: plan.seed, platform, planHash: hash, originalSteps: plan.walk.length, violation, plan: { ...body, hash: planHash(body) } };
        if (dir) entry.tape = writeJson(dir, 'tape.json', tape);
        const records = failureRecords({ plan, res, tape, platform, tapeFile: entry.tape });
        if (dir) writeJson(dir, 'failures.json', records);
        return records;
      };
      let records = saveFailure(plan);
      if (dir) writeJson(dir, 'report.json', { ...entry, stepsDetail: res.steps });
      if (opts.shrink && violation.step >= 0 && plan.walk.length > 1) {
        const prefix = { ...plan, walk: plan.walk.slice(0, violation.step + 1) };
        let shrunk = prefix;
        try {
          shrunk = await shrinkPlan(prefix, violation, { run: (p) => run(p, { keep: false }) });
        } catch (err) {
          log(`  shrink stopped: ${String(err?.message || err).slice(0, 200)}`);
        }
        records = saveFailure(shrunk);
        log(`  shrunk to ${shrunk.walk.length} of ${plan.walk.length} steps`);
      }
      // Repeats of a known fingerprint, and anything past the cap, are counted, not kept.
      summary.failureCount += records.length;
      for (const r of records) {
        const { fingerprint } = failureFingerprint(r);
        if (kept.has(fingerprint) || kept.size >= MAX_KEPT_FAILURES) continue;
        kept.add(fingerprint);
        summary.failures.push(r);
      }
    }
    // Infinite runs keep counts and failures only, not every round's result.
    if (opts.rounds !== Infinity) summary.results.push(entry);
  }
  return summary;
}

/** Every failures.json under `dir` (at most 4 levels deep), merged. Symlinks are not followed. */
export function collectFailures(dir, depth = 0) {
  if (depth > 4) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectFailures(full, depth + 1));
    else if (ent.isFile() && ent.name === 'failures.json') {
      const list = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (Array.isArray(list)) out.push(...list.filter((f) => f && typeof f.id === 'string' && typeof f.platform === 'string'));
    }
  }
  return out;
}

export async function main(argv = process.argv.slice(2), { shouldStop = () => false } = {}) {
  const opts = parseDownlevelArgs(argv);
  if (!opts.ok) {
    process.stderr.write(`${opts.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  const say = opts.json ? () => {} : (line) => process.stdout.write(`${line}\n`);
  let summary = { rounds: 0, passed: 0, failed: 0, failures: [], results: [] };
  try {
    if (opts.fileBugsFrom) summary.failures = collectFailures(path.resolve(opts.fileBugsFrom));
    else summary = await runRounds(opts, { log: say, shouldStop });
  } catch (err) {
    process.stderr.write(`fuzz-monkey-downlevel-qa: ${String(err?.message || err).slice(0, 300)}\n`);
    return opts.replay || opts.fileBugsFrom ? EXIT_USAGE : EXIT_FAIL;
  }
  let filing = null;
  if (opts.fileBugs || opts.fileBugsFrom) {
    try {
      filing = await fileBugs(summary.failures, { repo: opts.repo, dryRun: opts.dryRunBugs, maxIssues: opts.maxIssues, secrets: [CANARY], log: say });
      if (opts.filedIssuesOut && filing) {
        const byOracle = {};
        const byFingerprint = {};
        const fpToOracle = new Map();
        const fpToFamily = new Map();
        const familyToFps = new Map();
        for (const f of summary.failures) {
          const { fingerprint, family } = failureFingerprint(f);
          if (f.id) fpToOracle.set(fingerprint, f.id);
          fpToFamily.set(fingerprint, family);
          if (!familyToFps.has(family)) familyToFps.set(family, new Set());
          familyToFps.get(family).add(fingerprint);
        }
        const recordLink = (fp, rawRef) => {
          const ref = normalizeIssueRef(rawRef);
          if (!ref) return;
          if (fp) byFingerprint[fp] = ref;
          const fam = fpToFamily.get(fp);
          if (fam && familyToFps.has(fam)) {
            for (const siblingFp of familyToFps.get(fam)) byFingerprint[siblingFp] = ref;
          }
          const oracle = fpToOracle.get(fp);
          if (oracle && !byOracle[oracle]) byOracle[oracle] = ref;
        };
        for (const c of filing.created || []) recordLink(c.fingerprint, c.url);
        for (const c of filing.commented || []) recordLink(c.fingerprint, c.number);
        for (const s of filing.skipped || []) if (s.number) recordLink(s.fingerprint, s.number);
        const outPath = path.resolve(opts.filedIssuesOut);
        fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
        writeFileAtomic(outPath, `${JSON.stringify({ byFingerprint, byOracle }, null, 2)}\n`, { mode: 0o600 });
      }
    } catch (err) {
      process.stderr.write(`fuzz-monkey-downlevel-qa: bug filing failed: ${String(err?.message || err).slice(0, 300)}\n`);
      return EXIT_FAIL;
    }
  }
  const filingFailed = filing?.skipped.some((x) => x.reason === 'create-failed' || x.reason === 'comment-failed');
  const ok = summary.failed === 0 && !filingFailed;
  if (opts.json) {
    const failures = summary.failures.map((f) => ({ ...f, detail: redactForIssue(f.detail, { secrets: [CANARY] }) }));
    process.stdout.write(`${JSON.stringify({ ok, platform: opts.platformLabel || process.platform, ...summary, failures, filing }, null, 2)}\n`);
  }
  else {
    say(`\n${summary.passed}/${summary.rounds} rounds passed${summary.failed ? `; ${summary.failureCount} failure(s), ${summary.failures.length} distinct` : ''}`);
    if (filing?.dryRun) for (const p of filing.payloads) say(`\n[dry run] would ${p.action} ${p.number ? `on #${p.number}` : 'issue'}: ${p.title || ''}\n${p.body}`);
  }
  return ok ? EXIT_OK : EXIT_FAIL;
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  let stop = false;
  // First Ctrl+C: finish (and tear down) the current round, then stop. Second: stop now.
  let aborting = false;
  const onSignal = async (signal) => {
    if (aborting) return;
    if (stop) {
      aborting = true;
      await destroyAllSandboxes();
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    stop = true;
    process.stderr.write('fuzz-monkey-downlevel-qa: stopping after this round (press again to abort)\n');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  main(process.argv.slice(2), { shouldStop: () => stop }).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`fuzz-monkey-downlevel-qa crashed: ${String(err?.stack || err).slice(0, 2000)}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}
