#!/usr/bin/env node
// Automated CI / local publisher for Fuzz Monkey QA history (#727).
//
// Collects redacted JSONL ledger records (and optional failing replay tapes), appends them
// into `ledger/YYYY-MM.jsonl` in the private companion repo (`littledog-inds/hm-qa`), hardens
// `hm-qa/.gitignore`, regenerates `dashboard/index.html` and `README.md`, and pushes when
// `QA_HISTORY_TOKEN` is set (strictly no-op with exit 0 when absent).
// Zero runtime dependencies; every child process runs with `shell: false`; tokens never appear
// in argv, remote URLs, or logs.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from '../src/fs-safe.js';
import {
  appendLedgerRecords,
  assertConfinedPath,
  buildLedgerRecord,
  collectLedgerFiles,
  ensureHardenedGitignore,
  findLedgerLeaks,
  normalizeIssueRef,
  parseJsonlRecords,
  redactLedgerText,
} from './lib/fuzz-monkey-ledger.mjs';
import { generateDashboard } from './qa-history-dashboard.mjs';

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const DEFAULT_QA_REPO = 'littledog-inds/hm-qa';
export const DEFAULT_BRANCH = 'main';
export const DEFAULT_TOKEN_ENV = 'QA_HISTORY_TOKEN';
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

export const HELP = `Usage: node scripts/qa-history-publish.mjs --input <path> [options]

Appends sanitized Fuzz Monkey JSONL ledger batches and failing replay tapes into
littledog-inds/hm-qa, hardens .gitignore, and regenerates dashboard/index.html + README.md.
Strictly no-op (exit 0) when QA_HISTORY_TOKEN is unset (unless --target-dir is passed).

Options:
  --input <path>       JSONL file or directory containing ledger.jsonl / tape.json (repeatable).
  --repo <owner/name>  Target QA ledger repository (default: ${DEFAULT_QA_REPO}).
  --branch <name>      Target branch (default: ${DEFAULT_BRANCH}).
  --target-dir <dir>   Local hm-qa checkout directory (offline mode: no clone/push).
  --issues-map <file>  Optional JSON map ({ byOracle }) attaching GH #NNN issue links to errors.
  --token-env <name>   Env var holding the scoped push token (default: ${DEFAULT_TOKEN_ENV}).
  --dry-run            Stage and regenerate dashboard locally without pushing.
  --json               Print JSON summary to stdout.
  -h, --help           Show this help.
`;

/**
 * Parse CLI arguments for `scripts/qa-history-publish.mjs`.
 *
 * @param {string[]} argv
 */
export function parsePublishArgs(argv) {
  const opts = {
    help: false,
    inputs: [],
    repo: DEFAULT_QA_REPO,
    branch: DEFAULT_BRANCH,
    targetDir: null,
    issuesMap: null,
    tokenEnv: DEFAULT_TOKEN_ENV,
    dryRun: false,
    json: false,
  };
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
      if (flag === '-h' || flag === '--help') opts.help = true;
      else if (flag === '--input') opts.inputs.push(take());
      else if (flag === '--repo') {
        const r = take();
        if (!REPO_RE.test(r)) throw new Error('--repo must be <owner>/<name>');
        opts.repo = r;
      } else if (flag === '--branch') {
        const b = take();
        if (!BRANCH_RE.test(b) || b.includes('..') || b.startsWith('-')) throw new Error('--branch has an invalid branch name');
        opts.branch = b;
      } else if (flag === '--target-dir') opts.targetDir = take();
      else if (flag === '--issues-map') opts.issuesMap = take();
      else if (flag === '--token-env') {
        const e = take();
        if (!ENV_NAME_RE.test(e)) throw new Error('--token-env must be a valid uppercase env var name');
        opts.tokenEnv = e;
      } else if (flag === '--dry-run') {
        if (eq > 0) throw new Error('--dry-run takes no value');
        opts.dryRun = true;
      } else if (flag === '--json') {
        if (eq > 0) throw new Error('--json takes no value');
        opts.json = true;
      } else {
        throw new Error(`Unknown option: ${arg.slice(0, 60)}`);
      }
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  if (!opts.help && opts.inputs.length === 0) return { ok: false, error: 'at least one --input <path> is required' };
  return { ok: true, ...opts };
}

const GIT_ISOLATION_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
]);

/**
 * Build a scrubbed git environment isolated from any caller repository env vars, carrying token
 * authentication strictly via env config (never in argv, remote URL, or `.git/config`).
 *
 * @param {string} token
 * @param {NodeJS.ProcessEnv} [baseEnv]
 */
export function buildGitAuthEnv(token, baseEnv = process.env) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  /** @type {NodeJS.ProcessEnv} */
  const clean = { ...baseEnv };
  for (const key of GIT_ISOLATION_ENV_KEYS) delete clean[key];
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/**
 * Run `git` with `shell: false`, redacting any secret token from captured output.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, token?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runGit(args, { cwd, env = process.env, token = '', timeoutMs = 120_000 } = {}) {
  const scrub = (s) => (token ? String(s).replaceAll(token, '[REDACTED]') : String(s));
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: scrub(stdout),
        stderr: scrub(stderr),
      });
    });
  });
}

const ALLOWED_TAPE_KINDS = new Set([
  'hm-fuzz-monkey-lifecycle-tape',
  'hm-chaos-lifecycle-tape',
  'hm-downlevel-tape',
]);
const ALLOWED_PLAN_KINDS = new Set(['hm-downlevel-plan']);
const ALLOWED_PLAN_ENV_KEYS = Object.freeze([
  'row', 'rows', 'color', 'term', 'lang', 'sandboxPath', 'npmPrefix',
  'codexHome', 'xdg', 'offline', 'shims', 'targets', 'runtimeProfile', 'profile',
]);

/**
 * Strictly allowlist and redact a Fuzz Monkey replay tape schema so no arbitrary nested fields
 * (such as `pwd`, `password`, `credentials`, or diagnostic maps) can ever enter Git history.
 *
 * @param {any} raw
 * @param {{ secrets?: string[] }} [opts]
 * @returns {Record<string, any> | null}
 */
export function sanitizeReplayTape(raw, opts = {}) {
  if (!isValidReplayTape(raw)) return null;
  const r = (v, max = 1200) => redactLedgerText(v, { ...opts, max });
  const strOrUndef = (v, max = 120) => (typeof v === 'string' ? r(v, max) : undefined);
  const intOrUndef = (v) => (Number.isInteger(v) ? v : undefined);

  /** @type {Record<string, any>} */
  const cleanEnv = {};
  if (raw.plan.env && typeof raw.plan.env === 'object' && !Array.isArray(raw.plan.env)) {
    for (const key of ALLOWED_PLAN_ENV_KEYS) {
      if (!Object.hasOwn(raw.plan.env, key)) continue;
      const val = raw.plan.env[key];
      if (typeof val === 'number' && Number.isFinite(val)) cleanEnv[key] = val;
      else if (typeof val === 'string') cleanEnv[key] = r(val, 80);
    }
  }

  const cleanWalk = raw.plan.walk.slice(0, 200).map((step, idx) => {
    /** @type {Record<string, any>} */
    const s = { i: Number.isInteger(step?.i) ? step.i : idx, action: r(step?.action || '', 40) };
    if (typeof step?.item === 'string') s.item = r(step.item, 80);
    if (typeof step?.kind === 'string') s.kind = r(step.kind, 32);
    if (typeof step?.fault === 'string') s.fault = r(step.fault, 40);
    if (typeof step?.shimFault === 'string') s.shimFault = r(step.shimFault, 40);
    return s;
  });

  /** @type {Record<string, any>} */
  const cleanPlan = {
    schema: Number.isInteger(raw.plan.schema) ? raw.plan.schema : 1,
    seed: Number.isInteger(raw.plan.seed) ? raw.plan.seed : raw.seed,
    env: cleanEnv,
    walk: cleanWalk,
  };
  if (typeof raw.plan.kind === 'string' && ALLOWED_PLAN_KINDS.has(raw.plan.kind)) cleanPlan.kind = raw.plan.kind;
  if (typeof raw.plan.platform === 'string') cleanPlan.platform = r(raw.plan.platform, 32);
  if (Number.isInteger(raw.plan.steps)) cleanPlan.steps = raw.plan.steps;
  if (typeof raw.plan.hmVersion === 'string') cleanPlan.hmVersion = r(raw.plan.hmVersion, 40);
  if (typeof raw.plan.catalogHash === 'string') cleanPlan.catalogHash = r(raw.plan.catalogHash, 80);
  if (typeof raw.plan.target === 'string') cleanPlan.target = r(raw.plan.target, 40);
  if (typeof raw.plan.updateMode === 'string') cleanPlan.updateMode = r(raw.plan.updateMode, 32);
  if (typeof raw.plan.hash === 'string') cleanPlan.hash = r(raw.plan.hash, 80);
  if (Array.isArray(raw.plan.items)) {
    cleanPlan.items = raw.plan.items.slice(0, 80).map((it) => ({
      id: r(it?.id || '', 80),
      ...(typeof it?.kind === 'string' ? { kind: r(it.kind, 32) } : {}),
      ...(typeof it?.from === 'string' ? { from: r(it.from, 40) } : {}),
    }));
  }
  if (Array.isArray(raw.plan.harnesses)) {
    cleanPlan.harnesses = raw.plan.harnesses.slice(0, 40).map((h) => ({
      id: r(h?.id || '', 80),
      from: r(h?.from || '', 40),
    }));
  }
  if (Array.isArray(raw.plan.skills)) {
    cleanPlan.skills = raw.plan.skills.slice(0, 20).map((sk) => ({
      name: r(sk?.name || '', 60),
      copies: (Array.isArray(sk?.copies) ? sk.copies : []).slice(0, 10).map((c) => ({
        scope: r(c?.scope || '', 60),
        version: r(c?.version || '', 32),
      })),
    }));
  }
  if (raw.plan.faults && typeof raw.plan.faults === 'object' && !Array.isArray(raw.plan.faults)) {
    /** @type {Record<string, string>} */
    const cleanFaults = {};
    for (const [k, v] of Object.entries(raw.plan.faults).slice(0, 40)) {
      if (/^[a-z0-9][\w.-]{0,79}$/i.test(k) && typeof v === 'string') cleanFaults[k] = r(v, 40);
    }
    cleanPlan.faults = cleanFaults;
  }

  /** @type {Record<string, any>} */
  const cleanTape = {
    kind: raw.kind,
    schema: Number.isInteger(raw.schema) ? raw.schema : 1,
    seed: raw.seed,
    plan: cleanPlan,
  };
  const platform = strOrUndef(raw.platform, 32);
  if (platform !== undefined) cleanTape.platform = platform;
  const planHash = strOrUndef(raw.planHash, 80);
  if (planHash !== undefined) cleanTape.planHash = planHash;
  const originalSteps = intOrUndef(raw.originalSteps);
  if (originalSteps !== undefined) cleanTape.originalSteps = originalSteps;

  if (raw.violation && typeof raw.violation === 'object' && !Array.isArray(raw.violation)) {
    /** @type {Record<string, any>} */
    const v = {};
    if (Number.isInteger(raw.violation.step)) v.step = raw.violation.step;
    if (typeof raw.violation.action === 'string') v.action = r(raw.violation.action, 40);
    if (typeof raw.violation.id === 'string') v.id = r(raw.violation.id, 64);
    if (typeof raw.violation.kind === 'string') v.kind = r(raw.violation.kind, 32);
    if (typeof raw.violation.item === 'string') v.item = r(raw.violation.item, 80);
    if (typeof raw.violation.command === 'string') v.command = r(raw.violation.command, 120);
    if (typeof raw.violation.detail === 'string') v.detail = r(raw.violation.detail, 1200);
    cleanTape.violation = v;
  }

  return cleanTape;
}

/**
 * Validate that a parsed JSON object matches a known Fuzz Monkey replay tape schema.
 *
 * @param {any} raw
 * @returns {boolean}
 */
function isValidReplayTape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!ALLOWED_TAPE_KINDS.has(raw.kind)) return false;
  if (!Number.isInteger(raw.seed) || raw.seed < 0 || raw.seed > 0xffffffff) return false;
  if (!raw.plan || typeof raw.plan !== 'object' || !Array.isArray(raw.plan.walk)) return false;
  return true;
}

/**
 * Collect sanitized replay tape JSON files under input directories (depth-limited, no symlinks).
 *
 * @param {string[]} inputs
 * @param {number} [maxDepth]
 */
export function collectTapeFiles(inputs, maxDepth = 4) {
  const tapes = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name === 'tape.json') tapes.push(full);
    }
  };
  for (const input of inputs) {
    const resolved = path.resolve(input);
    let st;
    try {
      st = fs.lstatSync(resolved);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(resolved, 0);
    else if (st.isFile() && path.basename(resolved) === 'tape.json') tapes.push(resolved);
  }
  return tapes.sort();
}

/**
 * Load all ledger records from `--input` paths, re-redacting and optionally attaching GH issue links.
 *
 * @param {string[]} inputs
 * @param {{ issuesMapPath?: string | null, secrets?: string[] }} [opts]
 */
export function loadAndSanitizeBatch(inputs, { issuesMapPath = null, secrets = [] } = {}) {
  /** @type {Record<string, string>} */
  let byOracle = {};
  /** @type {Record<string, string>} */
  let byFingerprint = {};
  if (issuesMapPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(issuesMapPath), 'utf8'));
      if (parsed && typeof parsed.byOracle === 'object' && parsed.byOracle) byOracle = parsed.byOracle;
      if (parsed && typeof parsed.byFingerprint === 'object' && parsed.byFingerprint) byFingerprint = parsed.byFingerprint;
    } catch {
      // Optional enrichment map; ignore if absent/unreadable.
    }
  }

  const records = [];
  /** @type {string[]} */
  const recordSources = [];
  let invalidLines = 0;
  for (const input of inputs) {
    const files = collectLedgerFiles(input);
    for (const file of files) {
      const sourceDir = path.dirname(path.resolve(file));
      const parsed = parseJsonlRecords(fs.readFileSync(file, 'utf8'));
      invalidLines += parsed.invalidLines;
      for (const rec of parsed.records) {
        const enrichedErrors = (rec.errors || []).map((err) => {
          const byFp = err.fingerprint ? normalizeIssueRef(byFingerprint[err.fingerprint]) : null;
          const byOr = !err.fingerprint ? normalizeIssueRef(byOracle[err.oracle]) : null;
          const linked = err.issue || byFp || byOr;
          return { ...err, issue: linked };
        });
        records.push(buildLedgerRecord({ ...rec, errors: enrichedErrors }, { secrets }));
        recordSources.push(sourceDir);
      }
    }
  }
  return { records, recordSources, invalidLines };
}

/**
 * Copy sanitized replay tapes into `<repoDir>/tapes/<YYYY-MM>/<kind>-seed-<N>-<digest>.json`.
 * Using a content digest preserves distinct failures for the same seed across platforms/commits
 * while keeping repeated uploads of the same tape idempotent.
 *
 * @param {string} repoDir
 * @param {string[]} tapeFiles
 * @param {{ now?: Date, secrets?: string[] }} [opts]
 */
export function copySanitizedTapes(repoDir, tapeFiles, { now = new Date(), secrets = [] } = {}) {
  const rootDir = path.resolve(repoDir);
  const month = `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const written = [];
  /** @type {{ dest: string, relPath: string, runner: 'lifecycle' | 'downlevel', seed: number, sourceDir: string, tapeDir: string }[]} */
  const entries = [];
  for (const file of tapeFiles) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!isValidReplayTape(raw)) continue;
    const seed = raw.seed;
    const isDownlevel = String(raw.kind).toLowerCase().includes('downlevel');
    const kindSlug = isDownlevel ? 'update' : 'lifecycle';
    const destDir = path.join(rootDir, 'tapes', month);
    assertConfinedPath(rootDir, destDir);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const safeTape = sanitizeReplayTape(raw, { secrets });
    if (!safeTape || findLedgerLeaks(safeTape, { secrets }).length > 0) continue;
    const body = `${JSON.stringify(safeTape, null, 2)}\n`;
    const digest = crypto.createHash('sha256').update(body).digest('hex').slice(0, 12);
    const dest = path.join(destDir, `${kindSlug}-seed-${seed}-${digest}.json`);
    assertConfinedPath(rootDir, dest);
    writeFileAtomic(dest, body, { mode: 0o600 });
    const tapeDir = path.dirname(path.resolve(file));
    const sourceDir = /^seed-\d+$/.test(path.basename(tapeDir)) ? path.dirname(tapeDir) : tapeDir;
    const relPath = path.relative(rootDir, dest).split(path.sep).join('/');
    written.push(dest);
    entries.push({
      dest,
      relPath,
      runner: isDownlevel ? 'downlevel' : 'lifecycle',
      seed,
      planHash: typeof safeTape.planHash === 'string' ? safeTape.planHash.toLowerCase() : null,
      sourceDir,
      tapeDir,
    });
  }
  return Object.assign(written, { entries });
}

/**
 * Apply ledger append, replay tapes, hardened `.gitignore`, and dashboard regeneration into `repoDir`.
 *
 * @param {string} repoDir
 * @param {{ records: any[], recordSources?: string[], tapeFiles: string[], secrets?: string[], now?: Date }} batch
 */
export function applyLedgerUpdate(repoDir, { records, recordSources = [], tapeFiles, secrets = [], now = new Date() }) {
  const root = path.resolve(repoDir);
  assertConfinedPath(root, path.join(root, '.gitignore'));
  assertConfinedPath(root, path.join(root, 'ledger'));
  const gitignore = ensureHardenedGitignore(root);
  const tapes = copySanitizedTapes(root, tapeFiles, { now, secrets });
  // Match published tape strictly to FAILING records within the same artifact source directory
  // (and matching planHash when both carry one) so passing runs and other matrix legs never cross-link.
  /** @type {Map<string, typeof tapes.entries>} */
  const tapesBySourceRunnerSeed = new Map();
  for (const ent of tapes.entries || []) {
    const key = `${ent.sourceDir}\u0000${ent.runner}\u0000${ent.seed}`;
    if (!tapesBySourceRunnerSeed.has(key)) tapesBySourceRunnerSeed.set(key, []);
    tapesBySourceRunnerSeed.get(key).push(ent);
  }
  const linkedRecords = records.map((rec, idx) => {
    if (rec.outcome !== 'fail') return rec;
    const runner = String(rec.replayCmd || '').includes('fuzz-monkey-lifecycle-qa.mjs') ? 'lifecycle' : 'downlevel';
    const srcDir = recordSources[idx] || '';
    const candidates = srcDir ? (tapesBySourceRunnerSeed.get(`${srcDir}\u0000${runner}\u0000${rec.seed}`) || []) : [];
    const matched = candidates.find((ent) => !rec.planHash || !ent.planHash || rec.planHash === ent.planHash);
    if (!matched) return rec;
    // Keep replayCmd runnable from harness-mgr (seed-based) and store the hm-qa repo-relative tapePath separately.
    return buildLedgerRecord({ ...rec, runner, tapePath: matched.relPath }, { secrets });
  });
  const ledger = appendLedgerRecords(path.join(root, 'ledger'), linkedRecords, { secrets });
  const dashboard = generateDashboard({ dir: root, now });
  return { gitignore, ledger, tapes, dashboard };
}

/**
 * Publish sanitized ledger batch + tapes + dashboard to local target directory or remote `hm-qa` repo.
 *
 * @param {ReturnType<typeof parsePublishArgs> & { ok: true }} opts
 * @param {{ env?: NodeJS.ProcessEnv, git?: typeof runGit, log?: (line: string) => void }} [deps]
 */
export async function publishLedger(opts, { env = process.env, git = runGit, log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  const token = String(env[opts.tokenEnv] || '').trim();
  if (!opts.targetDir && !token) {
    log(`${opts.tokenEnv} is not set; skipping publish to ${opts.repo} (no-op).`);
    return {
      ok: true,
      skipped: true,
      reason: 'token-absent',
      repo: opts.repo,
      recordsLoaded: 0,
      invalidLines: 0,
    };
  }

  const secrets = token ? [token] : [];
  const { records, recordSources, invalidLines } = loadAndSanitizeBatch(opts.inputs, { issuesMapPath: opts.issuesMap, secrets });
  if (invalidLines > 0) {
    throw new Error(`Rejected ${invalidLines} malformed or unredacted ledger record(s) in input batch`);
  }
  const tapeFiles = collectTapeFiles(opts.inputs);

  if (opts.targetDir) {
    const applied = applyLedgerUpdate(opts.targetDir, { records, recordSources, tapeFiles, secrets });
    return {
      ok: true,
      skipped: false,
      mode: 'local-dir',
      written: applied.ledger.written,
      deduped: applied.ledger.skipped,
      tapesWritten: applied.tapes.length,
      gitignoreUpdated: applied.gitignore.changed,
      invalidLines,
      htmlPath: applied.dashboard.htmlPath,
      readmePath: applied.dashboard.readmePath,
    };
  }

  if (records.length === 0 && tapeFiles.length === 0) {
    log('No ledger records or replay tapes found; skipping publish (no-op).');
    return { ok: true, skipped: true, reason: 'empty-batch', repo: opts.repo, recordsLoaded: 0, invalidLines };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-qa-publish-'));
  const workDir = path.join(tmpRoot, 'repo');
  const remoteUrl = `https://github.com/${opts.repo}.git`;
  const gitEnv = buildGitAuthEnv(token, env);

  try {
    const cloneRes = await git(['clone', '--depth', '1', '--branch', opts.branch, remoteUrl, workDir], { env: gitEnv, token });
    if (cloneRes.code !== 0) {
      // Only initialize a brand-new branch when the remote is confirmed to have zero heads.
      const probeRes = await git(['ls-remote', '--heads', remoteUrl], { env: gitEnv, token });
      if (probeRes.code !== 0 || probeRes.stdout.trim() !== '') {
        throw new Error(`git clone failed for ${opts.repo}@${opts.branch}: ${cloneRes.stderr || probeRes.stderr}`);
      }
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const initRes = await git(['init', '-b', opts.branch], { cwd: workDir, env: gitEnv, token });
      if (initRes.code !== 0) throw new Error(`git init failed: ${initRes.stderr}`);
      await git(['remote', 'add', 'origin', remoteUrl], { cwd: workDir, env: gitEnv, token });
    }

    await git(['config', 'user.name', BOT_NAME], { cwd: workDir, env: gitEnv, token });
    await git(['config', 'user.email', BOT_EMAIL], { cwd: workDir, env: gitEnv, token });

    let applied = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      applied = applyLedgerUpdate(workDir, { records, recordSources, tapeFiles, secrets });
      const statusRes = await git(['status', '--porcelain'], { cwd: workDir, env: gitEnv, token });
      if (statusRes.code !== 0) throw new Error(`git status failed: ${statusRes.stderr}`);
      if (!statusRes.stdout.trim()) {
        log('Ledger and dashboard already up to date; nothing to push.');
        return {
          ok: true,
          skipped: true,
          reason: 'no-changes',
          repo: opts.repo,
          written: applied.ledger.written,
          deduped: applied.ledger.skipped,
          tapesWritten: applied.tapes.length,
          invalidLines,
        };
      }

      if (opts.dryRun) {
        log(`[dry-run] Would commit and push ${applied.ledger.written} record(s), ${applied.tapes.length} tape(s) to ${opts.repo}@${opts.branch}.`);
        return {
          ok: true,
          skipped: false,
          dryRun: true,
          repo: opts.repo,
          written: applied.ledger.written,
          deduped: applied.ledger.skipped,
          tapesWritten: applied.tapes.length,
          gitignoreUpdated: applied.gitignore.changed,
          invalidLines,
        };
      }

      const addRes = await git(['add', '.gitignore', 'ledger', 'dashboard', 'README.md', ...(applied.tapes.length ? ['tapes'] : [])], { cwd: workDir, env: gitEnv, token });
      if (addRes.code !== 0) throw new Error(`git add failed: ${addRes.stderr}`);
      const commitMsg = `chore(qa): append ${applied.ledger.written} Fuzz Monkey ledger record(s)`;
      const commitRes = await git(['commit', '-m', commitMsg], { cwd: workDir, env: gitEnv, token });
      if (commitRes.code !== 0) throw new Error(`git commit failed: ${commitRes.stderr}`);

      const pushRes = await git(['push', 'origin', `HEAD:refs/heads/${opts.branch}`], { cwd: workDir, env: gitEnv, token });
      if (pushRes.code === 0) {
        log(`Published ${applied.ledger.written} record(s) and ${applied.tapes.length} tape(s) to ${opts.repo}@${opts.branch}.`);
        return {
          ok: true,
          skipped: false,
          repo: opts.repo,
          branch: opts.branch,
          written: applied.ledger.written,
          deduped: applied.ledger.skipped,
          tapesWritten: applied.tapes.length,
          gitignoreUpdated: applied.gitignore.changed,
          invalidLines,
        };
      }
      if (attempt === 3) throw new Error(`git push failed after 3 attempts: ${pushRes.stderr}`);
      // Concurrent workflow leg pushed first: fetch, reset, and replay idempotent append.
      // Verify git is targeting our temp workDir before running reset --hard.
      const topRes = await git(['rev-parse', '--show-toplevel'], { cwd: workDir, env: gitEnv, token });
      if (topRes.code !== 0) throw new Error(`git rev-parse failed during retry: ${topRes.stderr}`);
      if (topRes.stdout.trim() && fs.realpathSync(topRes.stdout.trim()) !== fs.realpathSync(workDir)) {
        throw new Error('Refusing git reset outside temporary publish checkout');
      }
      const fetchRes = await git(['fetch', '--depth', '1', 'origin', opts.branch], { cwd: workDir, env: gitEnv, token });
      if (fetchRes.code !== 0) throw new Error(`git fetch failed during retry: ${fetchRes.stderr}`);
      const resetRes = await git(['reset', '--hard', 'FETCH_HEAD'], { cwd: workDir, env: gitEnv, token });
      if (resetRes.code !== 0) throw new Error(`git reset failed during retry: ${resetRes.stderr}`);
    }
    throw new Error('git push retry loop exited unexpectedly');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parsePublishArgs(argv);
  if (!opts.ok) {
    process.stderr.write(`${opts.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  try {
    const say = opts.json ? () => {} : (line) => process.stdout.write(`${line}\n`);
    const result = await publishLedger(opts, { log: say });
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return EXIT_OK;
  } catch (err) {
    process.stderr.write(`qa-history-publish: ${String(err?.message || err).slice(0, 400)}\n`);
    return EXIT_FAIL;
  }
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`qa-history-publish crashed: ${String(err?.message || err).slice(0, 400)}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}
