// Versioned, zero-dependency ledger record schema, redaction, validation, and JSONL storage
// for Fuzz Monkey QA runs (#727), inspired by Netflix's Chaos Monkey
// (https://netflix.github.io/chaosmonkey/).
//
// Every seed run emits one compact, secret/identity-redacted record stored in append-only
// monthly JSONL files (`ledger/YYYY-MM.jsonl`). Zero runtime dependencies; atomic 0600 writes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeFileAtomic } from '../../src/fs-safe.js';
import { redactForIssue } from './bug-filer.mjs';

export const LEDGER_SCHEMA_VERSION = 1;
export const LEDGER_SUITES = Object.freeze(['lifecycle', 'update', 'distro']);
export const LEDGER_OUTCOMES = Object.freeze(['pass', 'fail']);
export const PATH_SHAPES = Object.freeze(['plain', 'spaces', 'unicode']);
export const HM_QA_GITIGNORE_ENTRIES = Object.freeze([
  '.env.*',
  '*.pem',
  '*.key',
  '*.partial',
  '*.bak',
]);

const MONTH_FILE_RE = /^\d{4}-\d{2}\.jsonl$/;
const COMMIT_RE = /^(?:[0-9a-f]{7,40}|local)$/i;
const ISSUE_REF_RE = /^#[1-9]\d{0,7}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9._:@/+-]{1,120}$/;
const SAFE_REPLAY_FILE_RE = /^[A-Za-z0-9._-](?:[A-Za-z0-9._/-]{0,118}[A-Za-z0-9._-])?\.json$/;
const SAFE_TAPE_PATH_RE = /^tapes\/\d{4}-\d{2}\/(?:lifecycle|update)-seed-\d{1,10}-[0-9a-f]{12}\.json$/;
export const KNOWN_DOWNLEVEL_PROFILES = Object.freeze(new Set([
  'apt-only',
  'dnf-only',
  'yum-only',
  'zypper-only',
  'pacman-only',
  'apk-only',
  'linuxbrew',
  'brew',
  'winget-only',
  'winget-dev',
  'npm-only',
  'polyglot',
]));
export const SAFE_REPLAY_CMD_RE = /^node scripts\/fuzz-monkey-(?:lifecycle|downlevel)-qa\.mjs(?: --(?:seed \d{1,10}|profile [a-z0-9-]{1,32}|steps \d{1,3}|replay [A-Za-z0-9._-](?:[A-Za-z0-9._/-]{0,118}[A-Za-z0-9._-])?\.json))+$/;

/**
 * Construct a strictly allowlisted replay command from validated structured fields.
 * Untrusted arbitrary shell text is never copied into `replayCmd`.
 *
 * @param {{ runner?: 'lifecycle' | 'downlevel' | null, suite?: string, seed?: number, profile?: string | null, steps?: number | null, replayFile?: string | null, rawReplayCmd?: string | null }} info
 * @returns {string}
 */
export function buildSafeReplayCmd(info = {}) {
  const raw = String(info.rawReplayCmd || '');
  let runner = info.runner === 'lifecycle' || info.runner === 'downlevel' ? info.runner : null;
  if (!runner && raw) {
    if (raw.startsWith('node scripts/fuzz-monkey-lifecycle-qa.mjs')) runner = 'lifecycle';
    else if (raw.startsWith('node scripts/fuzz-monkey-downlevel-qa.mjs')) runner = 'downlevel';
  }
  if (!runner) {
    const suite = String(info.suite || 'lifecycle').toLowerCase();
    runner = suite === 'lifecycle' ? 'lifecycle' : 'downlevel';
  }
  const script = runner === 'lifecycle' ? 'scripts/fuzz-monkey-lifecycle-qa.mjs' : 'scripts/fuzz-monkey-downlevel-qa.mjs';

  // Extract only validated safe tokens if callers passed a legacy replayCmd string without structured fields.
  let replayFile = info.replayFile ? String(info.replayFile).replaceAll('\\', '/') : null;
  if (!replayFile && raw) {
    const m = /--replay\s+([A-Za-z0-9._/-]{1,120}\.json)(?:\s|$)/.exec(raw);
    if (m) replayFile = m[1];
  }
  if (replayFile && SAFE_REPLAY_FILE_RE.test(replayFile) && !replayFile.includes('..') && !replayFile.startsWith('/')) {
    return `node ${script} --replay ${replayFile}`;
  }

  const seedNum = Number(info.seed);
  if (!Number.isInteger(seedNum) || seedNum < 0 || seedNum > 0xffffffff) return '';
  const parts = [`node ${script}`, `--seed ${seedNum}`];

  if (runner === 'downlevel') {
    let profile = info.profile ? String(info.profile).toLowerCase() : null;
    if (!profile && raw) {
      const pm = /--profile\s+([a-z0-9-]{1,32})(?:\s|$)/.exec(raw);
      if (pm) profile = pm[1];
    }
    if (profile && KNOWN_DOWNLEVEL_PROFILES.has(profile)) parts.push(`--profile ${profile}`);
  }

  let steps = info.steps !== undefined && info.steps !== null ? Number(info.steps) : null;
  if (steps === null && raw) {
    const sm = /--steps\s+(\d{1,3})(?:\s|$)/.exec(raw);
    if (sm) steps = Number(sm[1]);
  }
  const maxSteps = runner === 'lifecycle' ? 200 : 60;
  if (Number.isInteger(steps) && steps >= 1 && steps <= maxSteps) parts.push(`--steps ${steps}`);

  const cmd = parts.join(' ');
  return SAFE_REPLAY_CMD_RE.test(cmd) ? cmd : '';
}

const EXTRA_SECRET_PATTERNS = Object.freeze([
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
  /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[A-Za-z]{2,}\b/g,
]);

const LEAK_CHECK_PATTERNS = Object.freeze([
  { name: 'github-token', re: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}\b/ },
  { name: 'api-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'bearer-token', re: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{12,}\b/i },
  { name: 'url-credentials', re: /https?:\/\/[^/\s:@]+:[^/\s@]+@/i },
  { name: 'unix-home-path', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+/ },
  { name: 'windows-home-path', re: /[A-Za-z]:\\Users\\[^\\\s'"`]+/i },
]);

/**
 * Redact secrets, tokens, URL credentials, email addresses, home/temp/sandbox paths,
 * and host/user identities from free-form ledger text.
 *
 * @param {unknown} text
 * @param {{ secrets?: string[], max?: number, home?: string, user?: string, host?: string }} [opts]
 * @returns {string}
 */
export function redactLedgerText(text, opts = {}) {
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 600;
  let out = redactForIssue(text, { ...opts, max: Math.max(max, 2000) });
  for (const re of EXTRA_SECRET_PATTERNS) {
    out = out.replace(re, (...args) => {
      // Preserve URL scheme when redacting https://user:pass@host
      if (re.source.startsWith('(https?:') && typeof args[1] === 'string') return `${args[1]}[REDACTED]@`;
      return '[REDACTED]';
    });
  }
  out = out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/**
 * Parse `/etc/os-release` text into a compact distro slug (e.g. `ubuntu-24.04`, `debian-12`, `alpine-3.23`).
 *
 * @param {string} text
 * @returns {string}
 */
export function parseOsReleaseDistro(text) {
  let id = '';
  let versionId = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'ID') id = val.toLowerCase();
    else if (key === 'VERSION_ID') versionId = val.toLowerCase();
  }
  const cleanId = id.replace(/[^a-z0-9._-]/g, '');
  const cleanVer = versionId.replace(/[^a-z0-9._-]/g, '');
  if (!cleanId) return 'linux';
  return cleanVer ? `${cleanId}-${cleanVer}` : cleanId;
}

/**
 * Detect sanitized machine metadata for a ledger record.
 *
 * @param {{
 *   os?: string,
 *   distro?: string,
 *   arch?: string,
 *   pkgManagers?: string[],
 *   envProfile?: string,
 *   pathShape?: string,
 *   osReleaseText?: string,
 * }} [overrides]
 */
export function detectMachineInfo(overrides = {}) {
  const osName = normalizeSlug(overrides.os || process.platform, 'unknown', 32);
  let distro = overrides.distro ? normalizeSlug(overrides.distro, '', 64) : '';
  if (!distro) {
    if (overrides.osReleaseText) {
      distro = parseOsReleaseDistro(overrides.osReleaseText);
    } else if (osName === 'linux') {
      try {
        distro = parseOsReleaseDistro(fs.readFileSync('/etc/os-release', 'utf8'));
      } catch {
        distro = 'linux';
      }
    } else if (osName === 'darwin') {
      distro = 'macos';
    } else if (osName === 'win32') {
      distro = 'windows';
    } else {
      distro = osName;
    }
  }
  const arch = normalizeSlug(overrides.arch || process.arch, 'unknown', 24);
  const pkgManagers = [...new Set(
    (Array.isArray(overrides.pkgManagers) ? overrides.pkgManagers : [])
      .map((pm) => normalizeSlug(pm, '', 32))
      .filter(Boolean)
  )].sort();
  const envProfile = normalizeSlug(overrides.envProfile || 'default', 'default', 64);
  const rawShape = String(overrides.pathShape || 'plain').toLowerCase();
  const pathShape = PATH_SHAPES.includes(rawShape) ? rawShape : 'plain';
  return { os: osName, distro, arch, pkgManagers, envProfile, pathShape };
}

/**
 * Normalize a compact identifier slug.
 *
 * @param {unknown} value
 * @param {string} fallback
 * @param {number} maxLen
 */
function normalizeSlug(value, fallback = '', maxLen = 64) {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/+-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Normalize a GitHub issue reference into `#NNN` or `null`.
 *
 * @param {unknown} issue
 * @returns {string | null}
 */
export function normalizeIssueRef(issue) {
  if (issue === null || issue === undefined || issue === '') return null;
  if (typeof issue === 'number' && Number.isInteger(issue) && issue > 0) return `#${issue}`;
  const str = String(issue).trim();
  const numMatch = /(?:^#?|\/issues\/)([1-9]\d{0,7})$/.exec(str);
  return numMatch ? `#${numMatch[1]}` : null;
}

/**
 * Normalize a commit SHA or fallback to `'local'`.
 *
 * @param {unknown} commit
 * @returns {string}
 */
function normalizeCommit(commit) {
  const str = String(commit ?? '').trim();
  if (/^[0-9a-f]{7,40}$/i.test(str)) return str.toLowerCase();
  return 'local';
}

/**
 * Normalize a timestamp to ISO-8601 UTC.
 *
 * @param {unknown} ts
 * @returns {string}
 */
function normalizeTimestamp(ts) {
  if (ts !== undefined && ts !== null && ts !== '') {
    const parsed = new Date(String(ts));
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Build a versioned, sanitized, compact ledger record for a single Fuzz Monkey seed run.
 *
 * @param {Record<string, any>} raw
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [redactOpts]
 */
export function buildLedgerRecord(raw, redactOpts = {}) {
  const r = (v, max = 300) => redactLedgerText(v, { ...redactOpts, max });
  const suiteRaw = String(raw?.suite || 'lifecycle').toLowerCase();
  const suite = LEDGER_SUITES.includes(suiteRaw) ? suiteRaw : 'lifecycle';
  const outcomeRaw = String(raw?.outcome || (Array.isArray(raw?.errors) && raw.errors.length > 0 ? 'fail' : 'pass')).toLowerCase();
  const outcome = outcomeRaw === 'fail' ? 'fail' : 'pass';
  const rawSeed = Number(raw?.seed);
  const seed = Number.isInteger(rawSeed) && rawSeed >= 0 && rawSeed <= 0xffffffff ? rawSeed : 0;
  const runIdRaw = String(raw?.runId || process.env.GITHUB_RUN_ID || 'local').trim();
  const runId = SAFE_TOKEN_RE.test(runIdRaw) ? runIdRaw : normalizeSlug(runIdRaw, 'local', 80);
  const commit = normalizeCommit(raw?.commit || process.env.GITHUB_SHA || 'local');
  const ts = normalizeTimestamp(raw?.ts);
  const machine = detectMachineInfo(raw?.machine || {});

  const installed = (Array.isArray(raw?.installed) ? raw.installed : [])
    .slice(0, 64)
    .map((entry) => ({
      id: normalizeSlug(entry?.id, 'unknown', 80),
      kind: normalizeSlug(entry?.kind || 'item', 'item', 24),
      version: r(entry?.version || 'unknown', 40),
      layout: normalizeSlug(entry?.layout || entry?.pm || 'unknown', 'unknown', 40),
    }))
    .filter((entry) => entry.id !== 'unknown');

  const actions = (Array.isArray(raw?.actions) ? raw.actions : [])
    .slice(0, 120)
    .map((a) => r(a, 140).replace(/\s+/g, ' '))
    .filter(Boolean);

  const upgraded = (Array.isArray(raw?.upgraded) ? raw.upgraded : [])
    .slice(0, 64)
    .map((u) => ({
      id: normalizeSlug(u?.id, 'unknown', 80),
      kind: normalizeSlug(u?.kind || 'item', 'item', 24),
      from: r(u?.from || 'unknown', 40),
      to: r(u?.to || 'unknown', 40),
      ok: Boolean(u?.ok),
    }))
    .filter((u) => u.id !== 'unknown');

  const errors = (Array.isArray(raw?.errors) ? raw.errors : [])
    .slice(0, 40)
    .map((e) => {
      const stepNum = Number(e?.step);
      const fp = typeof e?.fingerprint === 'string' && /^[0-9a-f]{8,64}$/i.test(e.fingerprint)
        ? e.fingerprint.toLowerCase()
        : null;
      return {
        step: Number.isInteger(stepNum) ? stepNum : -1,
        oracle: normalizeSlug(e?.oracle || e?.id || 'unknown', 'unknown', 64),
        summary: r(e?.summary || e?.detail || '', 400).replace(/[\r\n]+/g, ' '),
        issue: normalizeIssueRef(e?.issue),
        ...(fp ? { fingerprint: fp } : {}),
      };
    });

  const durationRaw = Number(raw?.durationMs);
  const durationMs = Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.round(durationRaw) : 0;
  const rawProfile = raw?.profile ? String(raw.profile).toLowerCase() : String(machine.envProfile || '').split('+')[0];
  const validProfile = KNOWN_DOWNLEVEL_PROFILES.has(rawProfile) ? rawProfile : null;
  const replayCmd = buildSafeReplayCmd({
    runner: raw?.runner || null,
    suite,
    seed,
    profile: validProfile,
    steps: raw?.steps,
    replayFile: raw?.replayFile,
    rawReplayCmd: raw?.replayCmd,
  });

  const tapePath = typeof raw?.tapePath === 'string' && SAFE_TAPE_PATH_RE.test(raw.tapePath) ? raw.tapePath : null;
  const planHash = typeof raw?.planHash === 'string' && /^[0-9a-f]{12,64}$/i.test(raw.planHash) ? raw.planHash.toLowerCase() : null;

  return {
    schema: LEDGER_SCHEMA_VERSION,
    ts,
    runId,
    commit,
    suite,
    seed,
    machine,
    installed,
    actions,
    upgraded,
    outcome,
    errors,
    durationMs,
    replayCmd,
    ...(planHash ? { planHash } : {}),
    ...(tapePath ? { tapePath } : {}),
  };
}

/**
 * Collect all raw string leaves from a value without JSON escaping so Windows backslash paths
 * and raw secrets are matched accurately.
 *
 * @param {unknown} value
 * @param {string[]} out
 */
function collectRawStrings(value, out) {
  if (typeof value === 'string') {
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRawStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k) out.push(k);
      collectRawStrings(v, out);
    }
  }
}

/**
 * Scan raw string fields of a record for any unredacted secret or personal home-path pattern.
 *
 * @param {unknown} value
 * @param {{ secrets?: string[] }} [opts]
 * @returns {string[]}
 */
export function findLedgerLeaks(value, opts = {}) {
  const strings = [];
  collectRawStrings(value, strings);
  const found = new Set();
  for (const s of strings) {
    for (const { name, re } of LEAK_CHECK_PATTERNS) {
      if (re.test(s)) found.add(name);
    }
    for (const secret of opts.secrets || []) {
      if (typeof secret === 'string' && secret.length >= 4 && s.includes(secret)) {
        found.add('explicit-secret');
        break;
      }
    }
  }
  return [...found];
}

/**
 * Validate a ledger record against schema v1 and leak-safety invariants.
 *
 * @param {any} record
 * @param {{ secrets?: string[] }} [opts]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateLedgerRecord(record, opts = {}) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, errors: ['record must be a JSON object'] };
  }
  if (record.schema !== LEDGER_SCHEMA_VERSION) errors.push(`schema must be ${LEDGER_SCHEMA_VERSION}`);
  if (typeof record.ts !== 'string' || Number.isNaN(new Date(record.ts).getTime())) errors.push('ts must be a valid ISO timestamp');
  if (typeof record.runId !== 'string' || !record.runId.trim()) errors.push('runId must be a non-empty string');
  if (typeof record.commit !== 'string' || !COMMIT_RE.test(record.commit)) errors.push('commit must be a 7-40 hex SHA or "local"');
  if (!LEDGER_SUITES.includes(record.suite)) errors.push(`suite must be one of ${LEDGER_SUITES.join(', ')}`);
  if (!Number.isInteger(record.seed) || record.seed < 0 || record.seed > 0xffffffff) errors.push('seed must be a uint32 integer');
  if (!LEDGER_OUTCOMES.includes(record.outcome)) errors.push(`outcome must be one of ${LEDGER_OUTCOMES.join(', ')}`);
  if (!Number.isInteger(record.durationMs) || record.durationMs < 0) errors.push('durationMs must be a non-negative integer');
  if (typeof record.replayCmd !== 'string' || (record.replayCmd !== '' && !SAFE_REPLAY_CMD_RE.test(record.replayCmd))) {
    errors.push('replayCmd must be empty or match the allowlisted Fuzz Monkey replay command format');
  }
  if (record.tapePath !== undefined && record.tapePath !== null && !SAFE_TAPE_PATH_RE.test(String(record.tapePath))) {
    errors.push('tapePath must match tapes/YYYY-MM/<kind>-seed-<n>-<digest>.json when present');
  }
  if (record.planHash !== undefined && record.planHash !== null && !/^[0-9a-f]{12,64}$/i.test(String(record.planHash))) {
    errors.push('planHash must be a hex digest when present');
  }

  const m = record.machine;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    errors.push('machine must be an object');
  } else {
    if (typeof m.os !== 'string' || !m.os) errors.push('machine.os must be a non-empty string');
    if (typeof m.distro !== 'string' || !m.distro) errors.push('machine.distro must be a non-empty string');
    if (typeof m.arch !== 'string' || !m.arch) errors.push('machine.arch must be a non-empty string');
    if (!Array.isArray(m.pkgManagers) || m.pkgManagers.some((p) => typeof p !== 'string')) errors.push('machine.pkgManagers must be a string array');
    if (typeof m.envProfile !== 'string' || !m.envProfile) errors.push('machine.envProfile must be a non-empty string');
    if (typeof m.pathShape !== 'string' || !m.pathShape) errors.push('machine.pathShape must be a non-empty string');
  }

  if (!Array.isArray(record.installed)) errors.push('installed must be an array');
  else {
    for (const item of record.installed) {
      if (!item || typeof item.id !== 'string' || typeof item.version !== 'string' || typeof item.layout !== 'string') {
        errors.push('installed entries must have string id, version, and layout');
        break;
      }
    }
  }

  if (!Array.isArray(record.actions) || record.actions.some((a) => typeof a !== 'string')) {
    errors.push('actions must be a string array');
  }

  if (!Array.isArray(record.upgraded)) errors.push('upgraded must be an array');
  else {
    for (const u of record.upgraded) {
      if (!u || typeof u.id !== 'string' || typeof u.from !== 'string' || typeof u.to !== 'string' || typeof u.ok !== 'boolean') {
        errors.push('upgraded entries must have id, from, to, and boolean ok');
        break;
      }
    }
  }

  if (!Array.isArray(record.errors)) errors.push('errors must be an array');
  else {
    for (const e of record.errors) {
      if (!e || !Number.isInteger(e.step) || typeof e.oracle !== 'string' || typeof e.summary !== 'string') {
        errors.push('errors entries must have integer step, string oracle, and string summary');
        break;
      }
      if (e.issue !== null && e.issue !== undefined && !ISSUE_REF_RE.test(String(e.issue))) {
        errors.push(`errors.issue must be #NNN or null (got ${String(e.issue).slice(0, 20)})`);
        break;
      }
      if (e.fingerprint !== undefined && e.fingerprint !== null && !/^[0-9a-f]{8,64}$/i.test(String(e.fingerprint))) {
        errors.push('errors.fingerprint must be a hex string when present');
        break;
      }
    }
  }

  const leaks = findLedgerLeaks(record, opts);
  if (leaks.length > 0) errors.push(`unredacted sensitive data detected: ${leaks.join(', ')}`);

  return { ok: errors.length === 0, errors };
}

/**
 * Compute the UTC monthly JSONL filename (`YYYY-MM.jsonl`) for a record timestamp.
 *
 * @param {string} ts
 * @returns {string}
 */
export function ledgerMonthFile(ts) {
  const d = new Date(String(ts));
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid ledger timestamp: ${String(ts).slice(0, 40)}`);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const name = `${year}-${month}.jsonl`;
  if (!MONTH_FILE_RE.test(name)) throw new Error(`Unsafe ledger filename: ${name}`);
  return name;
}

/**
 * Deterministic deduplication key for a ledger record.
 *
 * @param {any} record
 * @returns {string}
 */
export function recordDedupeKey(record) {
  const parts = [
    String(record?.schema ?? ''),
    String(record?.suite ?? ''),
    String(record?.runId ?? ''),
    String(record?.commit ?? ''),
    String(record?.seed ?? ''),
    String(record?.ts ?? ''),
    String(record?.machine?.os ?? ''),
    String(record?.machine?.distro ?? ''),
    String(record?.machine?.envProfile ?? ''),
    String(record?.outcome ?? ''),
  ].join('\u0000');
  return crypto.createHash('sha256').update(parts).digest('hex').slice(0, 24);
}

/**
 * Refuse symlink targets when writing ledger or dashboard files.
 *
 * @param {string} targetPath
 */
export function assertNotSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink path: ${path.basename(targetPath)}`);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return;
    throw err;
  }
}

/**
 * Verify that `targetPath` stays strictly inside `rootDir` and that neither `rootDir` nor any
 * existing intermediate or leaf path segment beneath `rootDir` is a symbolic link.
 *
 * @param {string} rootDir
 * @param {string} targetPath
 */
export function assertConfinedPath(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  assertNotSymlink(resolvedRoot);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside target root: ${path.basename(resolvedTarget)}`);
  }
  if (!rel) return;
  let cur = resolvedRoot;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue;
    cur = path.join(cur, seg);
    assertNotSymlink(cur);
  }
}

/**
 * Read lockfile metadata safely from an open non-following descriptor (zero TOCTOU).
 *
 * @param {string} lockPath
 */
function inspectLockFile(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink lockfile: ${path.basename(lockPath)}`);
    }
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      meta = null;
    }
    return { mtimeMs: st.mtimeMs, meta };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Check whether a PID is still alive on this host (`false` only when OS reports ESRCH).
 *
 * @param {number} pid
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ESRCH') return false;
    return true;
  }
}

/**
 * Attempt serialized dead-owner lock recovery under a dedicated `.recover` mutex so two writers
 * can never race to remove a newly acquired live lock.
 *
 * @param {string} lockPath
 */
function tryRecoverDeadLock(lockPath) {
  const recoverPath = `${lockPath}.recover`;
  let rfd;
  try {
    rfd = fs.openSync(recoverPath, 'wx', 0o600);
  } catch {
    return false;
  }
  try {
    const info = inspectLockFile(lockPath);
    if (!info) return false;
    const deadOwner = info.meta && Number.isInteger(info.meta.pid) && !isPidAlive(info.meta.pid);
    if (!deadOwner) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    try { fs.closeSync(rfd); } catch { /* ignore */ }
    fs.rmSync(recoverPath, { force: true });
  }
}

/**
 * Publish an initialized lockfile atomically (`tmp` -> `linkSync`) so a crash can never leave
 * an empty unrecoverable lockfile behind. Returns `true` if acquired, `false` on `EEXIST`.
 *
 * @param {string} lockPath
 * @param {string} nonce
 */
function tryAcquireLockFile(lockPath, nonce) {
  const payload = JSON.stringify({ pid: process.pid, nonce, ts: Date.now() });
  const tmpLock = `${lockPath}.init.${process.pid}.${nonce}`;
  let tfd = null;
  try {
    tfd = fs.openSync(tmpLock, 'wx', 0o600);
    writeAllSync(tfd, payload);
    fs.closeSync(tfd);
    tfd = null;
    fs.linkSync(tmpLock, lockPath);
    return true;
  } catch (err) {
    if (tfd !== null) {
      try { fs.closeSync(tfd); } catch { /* ignore */ }
    }
    const code = err && typeof err === 'object' && 'code' in err ? err.code : '';
    if (code === 'EEXIST') return false;
    if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
      // Fallback on filesystems without hard links: clean up lockPath if metadata write fails.
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        writeAllSync(fd, payload);
        fs.closeSync(fd);
        return true;
      } catch (fbErr) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          fs.rmSync(lockPath, { force: true });
        }
        if (fbErr && typeof fbErr === 'object' && 'code' in fbErr && fbErr.code === 'EEXIST') return false;
        throw fbErr;
      }
    }
    throw err;
  } finally {
    fs.rmSync(tmpLock, { force: true });
  }
}

/**
 * Acquire an owner-aware exclusive advisory lockfile to serialize concurrent writers to the same
 * JSONL ledger file. Lock metadata is published atomically via hard link, dead-owner recovery is
 * serialized behind a dedicated `.recover` lock, and release verifies this writer's nonce.
 *
 * @param {string} targetFile
 * @param {() => T} fn
 * @template T
 * @returns {T}
 */
function withFileLock(targetFile, fn) {
  const lockPath = `${targetFile}.lock`;
  const deadline = Date.now() + 5000;
  const nonce = crypto.randomUUID();
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;
  while (!acquired) {
    if (tryAcquireLockFile(lockPath, nonce)) {
      acquired = true;
      break;
    }
    if (tryRecoverDeadLock(lockPath)) continue;
    const info = inspectLockFile(lockPath);
    if (Date.now() >= deadline) {
      const ownerHint = info?.meta?.pid ? ` (pid ${info.meta.pid})` : '';
      throw new Error(`Timed out waiting for ledger lock ${path.basename(lockPath)}${ownerHint}`);
    }
    Atomics.wait(sleepBuf, 0, 0, 25);
  }
  try {
    return fn();
  } finally {
    const info = inspectLockFile(lockPath);
    if (info?.meta?.nonce === nonce) fs.rmSync(lockPath, { force: true });
  }
}

/**
 * Check whether an existing regular file is non-empty and lacks a trailing LF byte (O(1)).
 *
 * @param {string} resolved
 * @returns {boolean}
 */
function fileNeedsLeadingNewline(resolved) {
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return false;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0) return false;
    const tail = Buffer.alloc(1);
    const n = fs.readSync(fd, tail, 0, 1, st.size - 1);
    return n === 1 && tail[0] !== 0x0a;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Write an entire UTF-8 buffer to an open file descriptor, looping until all bytes are written.
 *
 * @param {number} fd
 * @param {string} text
 */
function writeAllSync(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error('Short write while appending to ledger file');
    offset += written;
  }
}

/**
 * Append validated ledger records to an explicit JSONL file (`0600`), serialized by an owner-aware
 * lockfile so concurrent writers never clobber each other and existing history is never rewritten.
 * Pass `{ dedupe: false }` for fresh per-round runner appends to avoid O(N) history rescans.
 *
 * @param {string} filePath
 * @param {any[]} records
 * @param {{ secrets?: string[], dedupe?: boolean }} [opts]
 */
export function appendJsonlFile(filePath, records, opts = {}) {
  const { dedupe = true } = opts;
  const resolved = path.resolve(filePath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  assertNotSymlink(parentDir);

  return withFileLock(resolved, () => {
    assertNotSymlink(resolved);
    let existingText = '';
    const seen = new Set();
    if (dedupe) {
      try {
        existingText = fs.readFileSync(resolved, 'utf8');
      } catch (err) {
        if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err;
      }
      for (const rawLine of existingText.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          seen.add(recordDedupeKey(JSON.parse(trimmed)));
        } catch {
          // Ignore malformed legacy lines when building dedupe set.
        }
      }
    }

    const newLines = [];
    let skipped = 0;
    for (const raw of records || []) {
      const check = validateLedgerRecord(raw, opts);
      if (!check.ok) throw new Error(`Invalid ledger record: ${check.errors.join('; ')}`);
      if (dedupe) {
        const key = recordDedupeKey(raw);
        if (seen.has(key)) {
          skipped++;
          continue;
        }
        seen.add(key);
      }
      newLines.push(JSON.stringify(raw));
    }

    if (newLines.length > 0) {
      const needsLeadingNewline = dedupe
        ? (existingText.length > 0 && !existingText.endsWith('\n'))
        : fileNeedsLeadingNewline(resolved);
      const chunk = `${needsLeadingNewline ? '\n' : ''}${newLines.join('\n')}\n`;
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(resolved, flags, 0o600);
      try {
        writeAllSync(fd, chunk);
      } finally {
        fs.closeSync(fd);
      }
    } else if (dedupe && existingText === '') {
      writeFileAtomic(resolved, '', { mode: 0o600 });
    }
    return { file: resolved, written: newLines.length, skipped };
  });
}

/**
 * Append validated ledger records into monthly files (`YYYY-MM.jsonl`) under `ledgerDir`.
 *
 * @param {string} ledgerDir
 * @param {any[]} records
 * @param {{ secrets?: string[] }} [opts]
 */
export function appendLedgerRecords(ledgerDir, records, opts = {}) {
  const dir = path.resolve(ledgerDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);

  /** @type {Map<string, any[]>} */
  const byMonth = new Map();
  for (const rec of records || []) {
    const check = validateLedgerRecord(rec, opts);
    if (!check.ok) throw new Error(`Invalid ledger record: ${check.errors.join('; ')}`);
    const monthFile = ledgerMonthFile(rec.ts);
    if (!byMonth.has(monthFile)) byMonth.set(monthFile, []);
    byMonth.get(monthFile).push(rec);
  }

  let written = 0;
  let skipped = 0;
  const files = [];
  for (const [monthFile, batch] of [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const target = path.join(dir, monthFile);
    if (path.dirname(path.resolve(target)) !== dir) {
      throw new Error(`Unsafe ledger path escape: ${monthFile}`);
    }
    const res = appendJsonlFile(target, batch, opts);
    written += res.written;
    skipped += res.skipped;
    files.push(target);
  }
  return { written, skipped, files };
}

/**
 * Parse JSONL text into validated records.
 *
 * @param {string} text
 * @param {{ strict?: boolean }} [opts]
 */
export function parseJsonlRecords(text, { strict = false } = {}) {
  const records = [];
  let invalidLines = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const check = validateLedgerRecord(parsed);
      if (check.ok) records.push(parsed);
      else if (strict) throw new Error(check.errors.join('; '));
      else invalidLines++;
    } catch (err) {
      if (strict) throw err;
      invalidLines++;
    }
  }
  return { records, invalidLines };
}

/**
 * Read all ledger JSONL files from a single `.jsonl` file, a `ledger/` directory,
 * or an `hm-qa` repository root containing `ledger/`. Skips symlinks.
 *
 * @param {string} targetPath
 * @param {{ order?: 'asc' | 'desc' }} [opts]
 */
export function readLedgerDir(targetPath, { order = 'desc' } = {}) {
  const resolved = path.resolve(targetPath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink ledger path: ${path.basename(resolved)}`);

  const files = [];
  if (st.isFile()) {
    files.push(resolved);
  } else if (st.isDirectory()) {
    const subLedger = path.join(resolved, 'ledger');
    let scanDir = resolved;
    try {
      const subSt = fs.lstatSync(subLedger);
      if (subSt.isDirectory() && !subSt.isSymbolicLink()) scanDir = subLedger;
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err;
    }
    for (const ent of fs.readdirSync(scanDir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      if (!ent.name.endsWith('.jsonl')) continue;
      files.push(path.join(scanDir, ent.name));
    }
    files.sort();
  }

  const records = [];
  let invalidLines = 0;
  for (const file of files) {
    const parsed = parseJsonlRecords(fs.readFileSync(file, 'utf8'));
    for (const rec of parsed.records) records.push(rec);
    invalidLines += parsed.invalidLines;
  }

  records.sort((a, b) => {
    const cmp = String(a.ts).localeCompare(String(b.ts));
    if (cmp !== 0) return order === 'asc' ? cmp : -cmp;
    return order === 'asc' ? a.seed - b.seed : b.seed - a.seed;
  });

  return { records, files, invalidLines };
}

/**
 * Recursively find all `*.jsonl` ledger files under an input directory (depth-limited, no symlinks).
 *
 * @param {string} inputPath
 * @param {number} [maxDepth]
 * @returns {string[]}
 */
export function collectLedgerFiles(inputPath, maxDepth = 4) {
  const resolved = path.resolve(inputPath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink input: ${path.basename(resolved)}`);
  if (st.isFile()) return resolved.endsWith('.jsonl') ? [resolved] : [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(resolved, 0);
  return out.sort();
}

/**
 * Ensure `hm-qa/.gitignore` includes hardened secret/temp ignore patterns (#727).
 *
 * @param {string} repoDir
 */
export function ensureHardenedGitignore(repoDir) {
  const dir = path.resolve(repoDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, '.gitignore');
  assertNotSymlink(target);
  let current = '';
  try {
    current = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err;
  }
  const existing = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = HM_QA_GITIGNORE_ENTRIES.filter((pattern) => !existing.has(pattern));
  if (missing.length === 0) return { changed: false, added: [], file: target };

  const prefix = current.length > 0 && !current.endsWith('\n') ? `${current}\n` : current;
  const header = existing.has('# Hardened QA ledger ignores (#727)') ? '' : '# Hardened QA ledger ignores (#727)\n';
  const next = `${prefix}${prefix && !prefix.endsWith('\n\n') ? '\n' : ''}${header}${missing.join('\n')}\n`;
  writeFileAtomic(target, next, { mode: 0o600 });
  return { changed: true, added: missing, file: target };
}

/**
 * Map a downlevel runner profile name into the package managers present on that profile.
 *
 * @param {string} profile
 * @param {Record<string, { pms: readonly string[] }>} profiles
 * @returns {string[]}
 */
export function pkgManagersFromProfile(profile, profiles) {
  const entry = profiles && Object.hasOwn(profiles, profile) ? profiles[profile] : null;
  if (!entry || !Array.isArray(entry.pms)) return ['npm'];
  return [...new Set(entry.pms.filter((pm) => pm !== 'bash' && pm !== 'curl'))].sort();
}

/**
 * Infer a normalized install layout string from package manager / runtime profile metadata.
 *
 * @param {{ pm?: string, layout?: string, runtimeProfile?: string }} info
 * @returns {string}
 */
export function normalizeInstallLayout(info = {}) {
  const raw = String(info.layout || info.pm || info.runtimeProfile || 'unknown').toLowerCase();
  if (raw === 'apt-get' || raw === 'apt') return 'apt';
  if (raw === 'node-tarball' || raw === 'tarball') return 'tarball-symlink';
  return normalizeSlug(raw, 'unknown', 40);
}

/**
 * Return the local OS name (`linux` | `darwin` | `win32`) safely for display/defaulting.
 */
export function currentPlatformName() {
  return os.platform();
}
