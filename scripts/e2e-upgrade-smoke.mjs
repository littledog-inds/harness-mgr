#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IS_WIN } from '../src/platform.js';
import {
  killProcessTree,
  resolveWindowsCommand,
  resolveWindowsPowerShellExe,
  runStreamingCommand,
} from '../src/updater.js';
import { extractSemver } from '../src/utilities.js';
import { compareSemver } from '../src/versions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_GO_MODULE_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/i;
const SAFE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const HYPHEN_RANGE_RE = /(?:^|\s)v?(\d+(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?)\s+-\s+v?(\d+(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/gi;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const POST_KILL_GRACE_MS = 5_000;
const NPM_ACTION_TIMEOUT_MS = 180_000;

/**
 * Representative harnesses requested for pre-release real upgrade E2E validation
 * (harnesses + utilities only; explicitly excludes LSPs, skills, and MCPs).
 */
export const SMOKE_HARNESS_SPECS = Object.freeze([
  Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    kind: 'harness',
    mode: 'live',
    installer: 'npm',
    npmPkg: '@anthropic-ai/claude-code',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
  Object.freeze({
    id: 'codex',
    name: 'OpenAI Codex CLI',
    kind: 'harness',
    mode: 'live',
    installer: 'npm',
    npmPkg: '@openai/codex',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    kind: 'harness',
    mode: 'live',
    installer: 'npm',
    npmPkg: '@opencode/cli',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
  Object.freeze({
    id: 'pi',
    name: 'Pi Coding Agent',
    kind: 'harness',
    mode: 'live',
    installer: 'npm',
    npmPkg: '@earendil-works/pi-coding-agent',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
]);

/**
 * Representative utilities for pre-release real upgrade E2E validation
 * across multiple package ecosystems (npm + Go).
 * Standalone/bootstrap targets (`hermes`, `util-uv`) are covered hermetically in `test/e2e-upgrades.test.js`.
 */
export const SMOKE_UTILITY_SPECS = Object.freeze([
  Object.freeze({
    id: 'util-ccusage',
    name: 'ccusage',
    kind: 'utility',
    mode: 'live',
    installer: 'npm',
    npmPkg: 'ccusage',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
  Object.freeze({
    id: 'util-repomix',
    name: 'Repomix',
    kind: 'utility',
    mode: 'live',
    installer: 'npm',
    npmPkg: 'repomix',
    stepsBack: 3,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
  Object.freeze({
    id: 'util-yq',
    name: 'yq',
    kind: 'utility',
    mode: 'live',
    installer: 'go',
    goModule: 'github.com/mikefarah/yq/v4',
    stepsBack: 2,
    platforms: Object.freeze(['linux', 'darwin', 'win32']),
  }),
]);

function parseOnlyIdsList(rawVal) {
  const ids = String(rawVal ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error('Option `--only` requires at least one non-empty target ID.');
  }
  return ids;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    offline: false,
    allowLive: false,
    onlyIds: null,
    hmBin: DEFAULT_HM_BIN,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--allow-live') {
      opts.allowLive = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--only') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('Option `--only` requires a comma-separated list of target IDs.');
      }
      opts.onlyIds = parseOnlyIdsList(next);
    } else if (arg.startsWith('--only=')) {
      opts.onlyIds = parseOnlyIdsList(arg.slice('--only='.length));
    } else if (arg === '--hm-bin') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('Option `--hm-bin` requires a path to bin/hm.js.');
      }
      opts.hmBin = path.resolve(next);
    } else if (arg.startsWith('--hm-bin=')) {
      const val = arg.slice('--hm-bin='.length).trim();
      if (!val) {
        throw new Error('Option `--hm-bin` requires a non-empty path.');
      }
      opts.hmBin = path.resolve(val);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.offline && !opts.dryRun) {
    throw new Error('Option `--offline` can only be used together with `--dry-run`.');
  }

  return opts;
}

/**
 * Select live and skipped harnesses/utilities for the given Node `process.platform`.
 */
export function selectPlatformSmokeTargets(platform = process.platform, opts = {}) {
  const hasOnlyOpt = opts.onlyIds !== undefined && opts.onlyIds !== null;
  let onlySet = null;
  if (hasOnlyOpt) {
    if (!Array.isArray(opts.onlyIds)) {
      throw new Error('Option `onlyIds` must be an array of target IDs.');
    }
    const cleaned = opts.onlyIds.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new Error('Option `onlyIds` must contain at least one target ID.');
    }
    onlySet = new Set(cleaned);
  }

  const allKnown = new Set([
    ...SMOKE_HARNESS_SPECS.map((s) => s.id),
    ...SMOKE_UTILITY_SPECS.map((s) => s.id),
  ]);
  if (onlySet) {
    for (const id of onlySet) {
      if (!allKnown.has(id)) {
        throw new Error(`Unknown smoke target ID "${id}". Known IDs: ${[...allKnown].join(', ')}`);
      }
    }
  }

  const partition = (specs) => {
    const live = [];
    const skipped = [];
    for (const spec of specs) {
      if (onlySet && !onlySet.has(spec.id)) continue;
      if (spec.mode === 'live' && spec.platforms.includes(platform)) {
        live.push(spec);
      } else {
        skipped.push({
          ...spec,
          skipReason:
            spec.skipReason ||
            `Not enabled for live upgrade testing on platform "${platform}".`,
        });
      }
    }
    return { live, skipped };
  };

  const harnesses = partition(SMOKE_HARNESS_SPECS);
  const utilities = partition(SMOKE_UTILITY_SPECS);

  return {
    platform,
    liveHarnesses: harnesses.live,
    skippedHarnesses: harnesses.skipped,
    liveUtilities: utilities.live,
    skippedUtilities: utilities.skipped,
  };
}

function parsePartialVersion(raw) {
  const m = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-([0-9A-Za-z.-]+))?$/i);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = m[2] !== undefined && /^\d+$/.test(m[2]) ? Number.parseInt(m[2], 10) : null;
  const patch = m[3] !== undefined && /^\d+$/.test(m[3]) ? Number.parseInt(m[3], 10) : null;
  const pre = m[4] || null;
  if (pre && (minor === null || patch === null)) return null;
  return { major, minor, patch, pre };
}

function satisfiesComparator(currentVer, token) {
  const t = token.trim();
  if (!t || t === '*' || t.toLowerCase() === 'x') return true;

  const opMatch = t.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/);
  if (!opMatch) return false;
  const op = opMatch[1] || '=';
  const parsed = parsePartialVersion(opMatch[2]);
  if (!parsed) return false;

  const low = `${parsed.major}.${parsed.minor ?? 0}.${parsed.patch ?? 0}${parsed.pre ? `-${parsed.pre}` : ''}`;
  const cmpLow = compareSemver(currentVer, low);
  if (cmpLow === null) return false;

  if (op === '>=') return cmpLow >= 0;
  if (op === '>') {
    if (parsed.minor === null) return compareSemver(currentVer, `${parsed.major + 1}.0.0`) >= 0;
    if (parsed.patch === null) return compareSemver(currentVer, `${parsed.major}.${parsed.minor + 1}.0`) >= 0;
    return cmpLow > 0;
  }
  if (op === '<') return cmpLow < 0;
  if (op === '<=') {
    if (parsed.minor === null) return compareSemver(currentVer, `${parsed.major + 1}.0.0`) < 0;
    if (parsed.patch === null) return compareSemver(currentVer, `${parsed.major}.${parsed.minor + 1}.0`) < 0;
    return cmpLow <= 0;
  }
  if (op === '^') {
    if (cmpLow < 0) return false;
    let upper;
    if (parsed.major > 0) upper = `${parsed.major + 1}.0.0`;
    else if ((parsed.minor ?? 0) > 0) upper = `0.${(parsed.minor ?? 0) + 1}.0`;
    else upper = `0.0.${(parsed.patch ?? 0) + 1}`;
    return compareSemver(currentVer, upper) < 0;
  }
  if (op === '~') {
    if (cmpLow < 0) return false;
    const upper =
      parsed.minor === null
        ? `${parsed.major + 1}.0.0`
        : `${parsed.major}.${parsed.minor + 1}.0`;
    return compareSemver(currentVer, upper) < 0;
  }
  if (parsed.minor === null) {
    return cmpLow >= 0 && compareSemver(currentVer, `${parsed.major + 1}.0.0`) < 0;
  }
  if (parsed.patch === null) {
    return cmpLow >= 0 && compareSemver(currentVer, `${parsed.major}.${parsed.minor + 1}.0`) < 0;
  }
  return cmpLow === 0;
}

/**
 * Evaluate npm `engines.node` semver range (`||` unions, hyphen ranges `A - B`, and AND comparators).
 * Returns false for unrecognized ranges rather than silently selecting an incompatible build.
 */
export function isNodeEngineCompatible(versionMeta, currentNodeVersion) {
  if (typeof currentNodeVersion !== 'string' || !currentNodeVersion.trim()) return true;
  const rawEngine = versionMeta?.engines?.node;
  if (typeof rawEngine !== 'string' || !rawEngine.trim()) return true;

  const branches = rawEngine.split('||').map((s) => s.trim()).filter(Boolean);
  if (branches.length === 0) return true;

  for (const branch of branches) {
    const withHyphensExpanded = branch.replace(HYPHEN_RANGE_RE, ' >=$1 <=$2');
    const normalized = withHyphensExpanded.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((tok) => satisfiesComparator(currentNodeVersion, tok))) {
      return true;
    }
  }
  return false;
}

/**
 * Pick a stable, non-deprecated, Node-compatible npm version strictly older than `dist-tags.latest`.
 */
export function resolveDownlevelNpmVersion(packument, opts = {}) {
  if (!packument || typeof packument !== 'object') return null;
  const latest = typeof packument['dist-tags']?.latest === 'string'
    ? packument['dist-tags'].latest.trim()
    : '';
  if (!latest || !SAFE_SEMVER_RE.test(latest) || compareSemver(latest, latest) !== 0) {
    return null;
  }

  const versionsObj = packument.versions;
  if (!versionsObj || typeof versionsObj !== 'object') return null;

  const stepsBack = Number.isInteger(opts.stepsBack) && opts.stepsBack >= 1 ? opts.stepsBack : 3;
  const currentNodeVersion =
    typeof opts.currentNodeVersion === 'string' && opts.currentNodeVersion.trim()
      ? opts.currentNodeVersion.trim()
      : Number.isFinite(opts.currentNodeMajor)
        ? `${Math.trunc(opts.currentNodeMajor)}.0.0`
        : String(process.versions.node || '22.0.0');

  const latestMeta = versionsObj[latest];
  if (latestMeta && !isNodeEngineCompatible(latestMeta, currentNodeVersion)) {
    return null;
  }

  const compatOlder = [];
  for (const [ver, meta] of Object.entries(versionsObj)) {
    if (!STABLE_SEMVER_RE.test(ver)) continue;
    const cmp = compareSemver(ver, latest);
    if (cmp === null || cmp >= 0) continue;
    if (meta && typeof meta.deprecated === 'string' && meta.deprecated.trim()) continue;
    if (!isNodeEngineCompatible(meta, currentNodeVersion)) continue;
    compatOlder.push(ver);
  }

  if (compatOlder.length === 0) return null;

  compatOlder.sort((a, b) => compareSemver(a, b));
  const idx = Math.max(0, compatOlder.length - stepsBack);
  return { latest, target: compatOlder[idx] };
}

/**
 * Select a pinned downlevel stable semver from a Go module proxy `/@v/list` payload.
 * Returns `{ latest, target }` (without leading `v`) or `null` if no older stable version exists.
 */
export function resolveDownlevelGoVersion(versionsText, { latestVersion = null, stepsBack = 2 } = {}) {
  if (typeof versionsText !== 'string' || !versionsText.trim()) return null;
  const stableSet = new Set();
  for (const rawLine of versionsText.split(/\r?\n/)) {
    const clean = rawLine.trim().replace(/^v/i, '');
    if (STABLE_SEMVER_RE.test(clean)) {
      stableSet.add(clean);
    }
  }
  const sorted = [...stableSet].sort((a, b) => compareSemver(a, b));
  if (sorted.length < 2) return null;

  const explicitLatest =
    typeof latestVersion === 'string' ? latestVersion.trim().replace(/^v/i, '') : '';
  const latest =
    explicitLatest && STABLE_SEMVER_RE.test(explicitLatest)
      ? explicitLatest
      : sorted[sorted.length - 1];
  const older = sorted.filter((v) => {
    const cmp = compareSemver(v, latest);
    return cmp !== null && cmp < 0;
  });
  if (older.length === 0) return null;

  const idx = Math.max(0, older.length - Math.max(1, Number(stepsBack) || 1));
  return { latest, target: older[idx] };
}

/**
 * Parse and validate `hm status --json` output.
 */
export function parseHmStatusJson(rawStdout) {
  if (typeof rawStdout !== 'string' || !rawStdout.trim()) {
    throw new Error('hm status --json produced empty stdout.');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    throw new Error(`Failed to parse hm status --json output: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('hm status --json root must be a JSON object.');
  }
  if (!Array.isArray(parsed.harnesses) || !Array.isArray(parsed.utilities)) {
    throw new Error('hm status --json output missing required harnesses/utilities arrays.');
  }
  const harnessesById = new Map();
  for (const h of parsed.harnesses) {
    if (h && typeof h.id === 'string') harnessesById.set(h.id, h);
  }
  const utilitiesById = new Map();
  for (const u of parsed.utilities) {
    if (u && typeof u.id === 'string') utilitiesById.set(u.id, u);
  }
  return {
    harnesses: parsed.harnesses,
    utilities: parsed.utilities,
    harnessesById,
    utilitiesById,
  };
}

function normalizeVersionToken(v) {
  if (typeof v !== 'string') return '';
  return v.trim().replace(/^v/i, '');
}

function normalizeComparablePath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const norm = pathMod.normalize(p.trim());
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Validate a detected pre-upgrade installation from `hm status --json` BEFORE executing any updater.
 * Prevents silently updating a shadowing native binary or wrong package.
 */
export function validatePreflightTarget(entry, spec, expectedDownlevel) {
  if (!entry || !entry.installed) {
    const pkgLabel = spec.installer === 'go' ? `${spec.goModule}@v${expectedDownlevel}` : `${spec.npmPkg}@${expectedDownlevel}`;
    return {
      ok: false,
      reason: `hm status --json did not detect installed ${spec.kind} "${spec.id}" after installing ${pkgLabel}.`,
    };
  }

  const version = normalizeVersionToken(spec.kind === 'harness' ? entry.installedVersion : entry.version);
  const expected = normalizeVersionToken(expectedDownlevel);
  if (!version) {
    return { ok: false, reason: `hm status --json reported no version for ${spec.kind} "${spec.id}".` };
  }
  const verCmp = compareSemver(version, expected);
  if (verCmp !== null ? verCmp !== 0 : version !== expected) {
    return {
      ok: false,
      reason: `Preflight version mismatch for "${spec.id}": detected ${version}, expected pinned ${expected} (activePath=${entry.activePath}, source=${entry.source}).`,
    };
  }

  if (spec.installer === 'npm' && spec.npmPkg) {
    if (spec.kind === 'harness') {
      const expectedSource = `npm (${spec.npmPkg})`;
      if (entry.source !== expectedSource || entry.npmPackage !== spec.npmPkg) {
        return {
          ok: false,
          reason: `Preflight source mismatch for harness "${spec.id}": expected source "${expectedSource}" (pkg ${spec.npmPkg}), got source="${entry.source}" pkg="${entry.npmPackage}" (activePath=${entry.activePath}).`,
        };
      }
      if (entry.health && entry.health !== 'ok') {
        return {
          ok: false,
          reason: `Preflight health check failed for harness "${spec.id}": health="${entry.health}" (${entry.healthNote || 'no detail'}).`,
        };
      }
    } else if (entry.source !== 'npm' || entry.npmPkg !== spec.npmPkg) {
      return {
        ok: false,
        reason: `Preflight source mismatch for utility "${spec.id}": expected source="npm" (pkg ${spec.npmPkg}), got source="${entry.source}" pkg="${entry.npmPkg}" (activePath=${entry.activePath}).`,
      };
    }

    const act = entry.updateAction;
    if (
      !act ||
      act.cmd !== 'npm' ||
      !Array.isArray(act.args) ||
      !act.args.includes(`${spec.npmPkg}@latest`)
    ) {
      return {
        ok: false,
        reason: `Preflight updateAction mismatch for "${spec.id}": expected npm install targeting "${spec.npmPkg}@latest", got ${JSON.stringify(act)}.`,
      };
    }
  } else if (spec.installer === 'go' && spec.goModule) {
    if (entry.source !== 'go') {
      return {
        ok: false,
        reason: `Preflight source mismatch for Go utility "${spec.id}": expected source="go", got source="${entry.source}" (activePath=${entry.activePath}).`,
      };
    }
    const act = entry.updateAction;
    if (
      !act ||
      act.cmd !== 'go' ||
      !Array.isArray(act.args) ||
      !act.args.includes(`${spec.goModule}@latest`)
    ) {
      return {
        ok: false,
        reason: `Preflight updateAction mismatch for Go utility "${spec.id}": expected go install targeting "${spec.goModule}@latest", got ${JSON.stringify(act)}.`,
      };
    }
  } else if (!entry.updateAction?.cmd) {
    return {
      ok: false,
      reason: `Preflight reported no automated updateAction for "${spec.id}" (source=${entry.source}).`,
    };
  }

  if (!entry.activePath || typeof entry.activePath !== 'string') {
    return { ok: false, reason: `Preflight missing activePath for "${spec.id}".` };
  }

  return { ok: true, version };
}

/**
 * Verify that the post-upgrade status entry still points to the same package and install path/prefix
 * as the preflight entry (preventing a broken upgrade from passing via a second shadowing install).
 */
export function validatePostUpgradeTarget(afterEntry, beforeEntry, spec, platform = process.platform) {
  if (!afterEntry || !afterEntry.installed) {
    return { ok: false, reason: `Post-upgrade hm status no longer detects "${spec.id}" as installed.` };
  }

  if (spec.installer === 'npm' && spec.npmPkg) {
    if (spec.kind === 'harness') {
      const expectedSource = `npm (${spec.npmPkg})`;
      if (afterEntry.source !== expectedSource || afterEntry.npmPackage !== spec.npmPkg) {
        return {
          ok: false,
          reason: `Post-upgrade source drifted for harness "${spec.id}": expected "${expectedSource}", got "${afterEntry.source}" (${afterEntry.activePath}).`,
        };
      }
      if (afterEntry.health && afterEntry.health !== 'ok') {
        return {
          ok: false,
          reason: `Post-upgrade harness health is "${afterEntry.health}" (${afterEntry.healthNote || 'no detail'}).`,
        };
      }
    } else if (afterEntry.source !== 'npm' || afterEntry.npmPkg !== spec.npmPkg) {
      return {
        ok: false,
        reason: `Post-upgrade source drifted for utility "${spec.id}": expected source="npm" (${spec.npmPkg}), got "${afterEntry.source}" (${afterEntry.activePath}).`,
      };
    }
  } else if (spec.installer === 'go' && spec.goModule) {
    if (afterEntry.source !== 'go') {
      return {
        ok: false,
        reason: `Post-upgrade source drifted for Go utility "${spec.id}": expected source="go", got "${afterEntry.source}" (${afterEntry.activePath}).`,
      };
    }
  }

  const beforePath = normalizeComparablePath(beforeEntry?.activePath, platform);
  const afterPath = normalizeComparablePath(afterEntry?.activePath, platform);
  if (!afterPath) {
    return { ok: false, reason: `Post-upgrade status missing activePath for "${spec.id}".` };
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const beforeDir = beforePath ? pathMod.dirname(beforePath) : '';
  const afterDir = pathMod.dirname(afterPath);
  if (beforeDir && afterDir !== beforeDir) {
    return {
      ok: false,
      reason: `Post-upgrade active installation shifted from "${beforeEntry.activePath}" to "${afterEntry.activePath}".`,
    };
  }

  return { ok: true };
}

/**
 * Evaluate whether a tool's version strictly advanced, reached `expectedLatest` (or newer),
 * and passed live executable verification.
 */
export function evaluateUpgradeResult({
  id,
  kind,
  beforeVersion,
  afterVersion,
  expectedDownlevel = null,
  expectedLatest = null,
  liveProbeVersion = undefined,
}) {
  const before = normalizeVersionToken(beforeVersion);
  const after = normalizeVersionToken(afterVersion);
  const expected = normalizeVersionToken(expectedDownlevel);
  const latest = normalizeVersionToken(expectedLatest);

  if (!before) {
    return { ok: false, id, kind, beforeVersion: null, afterVersion: after || null, reason: 'Missing pre-upgrade version.' };
  }
  if (expected) {
    const expCmp = compareSemver(before, expected);
    if (expCmp !== null ? expCmp !== 0 : before !== expected) {
      return {
        ok: false,
        id,
        kind,
        beforeVersion: before,
        afterVersion: after || null,
        reason: `Pre-upgrade version ${before} did not match installed downlevel target ${expected}.`,
      };
    }
  }
  if (!after) {
    return { ok: false, id, kind, beforeVersion: before, afterVersion: null, reason: 'Missing post-upgrade version.' };
  }

  const cmp = compareSemver(before, after);
  if (cmp === null) {
    return {
      ok: false,
      id,
      kind,
      beforeVersion: before,
      afterVersion: after,
      reason: `Could not compare versions "${before}" -> "${after}" as semver.`,
    };
  }
  if (cmp >= 0) {
    return {
      ok: false,
      id,
      kind,
      beforeVersion: before,
      afterVersion: after,
      reason: `Version did not advance (${before} -> ${after}).`,
    };
  }
  if (latest) {
    const latestCmp = compareSemver(after, latest);
    if (latestCmp === null || latestCmp < 0) {
      return {
        ok: false,
        id,
        kind,
        beforeVersion: before,
        afterVersion: after,
        reason: `Incomplete upgrade: reached ${after}, below resolved latest ${latest}.`,
      };
    }
  }
  if (liveProbeVersion !== undefined) {
    const probed = normalizeVersionToken(liveProbeVersion);
    if (!probed) {
      return {
        ok: false,
        id,
        kind,
        beforeVersion: before,
        afterVersion: after,
        reason: 'Post-upgrade executable `--version` probe failed or returned no semver.',
      };
    }
    const probeCmp = compareSemver(probed, after);
    if (probeCmp !== null ? probeCmp !== 0 : probed !== after) {
      return {
        ok: false,
        id,
        kind,
        beforeVersion: before,
        afterVersion: after,
        reason: `Post-upgrade executable \`--version\` (${probed}) did not match hm status version (${after}).`,
      };
    }
  }
  return { ok: true, id, kind, beforeVersion: before, afterVersion: after, reason: 'Upgraded cleanly.' };
}

function formatVerdictCounts(report) {
  if (report.dryRun) {
    const planned = Number.isFinite(report.plannedCount) ? report.plannedCount : 0;
    return `PLAN (${planned} planned, ${report.skippedCount} skipped)`;
  }
  return `${report.ok ? 'PASS' : 'FAIL'} (${report.passedCount} passed, ${report.failedCount} failed, ${report.skippedCount} skipped)`;
}

export function formatSmokeSummaryText(report) {
  const lines = [
    `=== E2E Real Upgrade Smoke (${report.platform} / Node ${report.nodeVersion}${report.dryRun ? ' / DRY-RUN' : ''}) ===`,
    '',
    'KIND     ID             STATUS   BEFORE        AFTER         NOTES',
    '-------  -------------  -------  ------------  ------------  ------------------------------',
  ];
  for (const row of report.rows) {
    const kind = String(row.kind || '').padEnd(7);
    const id = String(row.id || '').padEnd(13);
    const status = String(row.status || '').padEnd(7);
    const before = String(row.beforeVersion || '—').padEnd(12);
    const after = String(row.afterVersion || '—').padEnd(12);
    lines.push(`${kind}  ${id}  ${status}  ${before}  ${after}  ${row.note || ''}`);
  }
  lines.push('');
  lines.push(`Verdict: ${formatVerdictCounts(report)}`);
  return lines.join('\n');
}

export function formatSmokeSummaryMarkdown(report) {
  const esc = (s) => String(s ?? '—').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    `### E2E Real Upgrade Smoke — \`${esc(report.platform)}\` (Node \`${esc(report.nodeVersion)}\`)${report.dryRun ? ' [DRY-RUN]' : ''}`,
    '',
    '| Kind | ID | Status | Before | After | Notes |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of report.rows) {
    lines.push(
      `| ${esc(row.kind)} | \`${esc(row.id)}\` | **${esc(row.status)}** | \`${esc(row.beforeVersion || '—')}\` | \`${esc(row.afterVersion || '—')}\` | ${esc(row.note || '')} |`
    );
  }
  lines.push('');
  lines.push(`**Verdict:** ${formatVerdictCounts(report)}`);
  return lines.join('\n');
}

async function fetchNpmPackument(pkgName, timeoutMs = 15_000) {
  if (!SAFE_NPM_PKG_RE.test(pkgName)) {
    throw new Error(`Refused to fetch unsafe npm package name: ${pkgName}`);
  }
  const encoded = encodeURIComponent(pkgName).replaceAll('%40', '@');
  const url = `https://registry.npmjs.org/${encoded}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        Accept: 'application/vnd.npm.install-v1+json',
        'User-Agent': 'harness-mgr-e2e-smoke/1.0',
      },
    });
    if (!res.ok) {
      throw new Error(`npm registry returned HTTP ${res.status} for ${pkgName}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoModuleVersions(goModule, timeoutMs = 20_000) {
  if (!SAFE_GO_MODULE_RE.test(goModule)) {
    throw new Error(`Refused unsafe Go module path: ${goModule}`);
  }
  const encodedPath = goModule
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const headers = { 'User-Agent': 'harness-mgr-e2e-smoke/1.0' };
  const [latestRes, listRes] = await Promise.all([
    fetch(`https://proxy.golang.org/${encodedPath}/@latest`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, Accept: 'application/json' },
    }),
    fetch(`https://proxy.golang.org/${encodedPath}/@v/list`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    }),
  ]);
  if (!listRes.ok) {
    throw new Error(`Go module proxy returned HTTP ${listRes.status} for ${goModule}/@v/list`);
  }
  let latestVersion = null;
  if (latestRes.ok) {
    try {
      const latestJson = await latestRes.json();
      if (typeof latestJson?.Version === 'string') latestVersion = latestJson.Version;
    } catch {}
  }
  const listText = await listRes.text();
  return { latestVersion, listText };
}

function prependPathDir(env, dir, platform = process.platform) {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const pathKey = isWin
    ? Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path'
    : 'PATH';
  const curPath = env[pathKey] || '';
  const normTarget = dir.replace(/[\\/]+$/, '');
  const cmpTarget = isWin ? normTarget.toLowerCase() : normTarget;
  const rest = curPath
    .split(sep)
    .map((d) => d.trim())
    .filter((d) => {
      if (!d) return false;
      const cleaned = d.replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
      return (isWin ? cleaned.toLowerCase() : cleaned) !== cmpTarget;
    });
  env[pathKey] = rest.length > 0 ? `${dir}${sep}${rest.join(sep)}` : dir;
}

export function buildSmokeEnv(configDir, baseEnv = process.env, platform = process.platform, { homeDir = os.homedir() } = {}) {
  const env = { ...baseEnv, HM_CONFIG_DIR: configDir, HM_NO_AUTO_BACKUP: '1', NO_COLOR: '1' };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const goBinDir = pathMod.join(homeDir, 'go', 'bin');
  try {
    fs.mkdirSync(goBinDir, { recursive: true });
  } catch {}
  env.GOBIN = goBinDir;
  prependPathDir(env, goBinDir, platform);

  if (platform === 'win32') {
    const appData = env.APPDATA || pathMod.join(homeDir, 'AppData', 'Roaming');
    const winNpmDir = pathMod.join(appData, 'npm');
    try {
      fs.mkdirSync(winNpmDir, { recursive: true });
    } catch {}
    env.npm_config_prefix = winNpmDir;
    prependPathDir(env, winNpmDir, platform);
  }
  return env;
}

function makeDeadlineSignal(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
}

/**
 * Spawn a Node script with `shell: false`, bounded capture, cancellation via AbortSignal,
 * and deterministic close-wait after timeout/cancellation termination.
 */
function runNodeCapture(scriptPath, args, env, { timeoutMs = 180_000, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, code: -1, timedOut: false, cancelled: true, stdout: '', stderr: 'Cancelled before start.' });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let postKillTimer = null;

    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env,
      shell: false,
      detached: !IS_WIN,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanup = () => {
      clearTimeout(timer);
      if (postKillTimer) clearTimeout(postKillTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const initiateTermination = () => {
      killProcessTree(child);
      if (!postKillTimer) {
        postKillTimer = setTimeout(() => {
          finish({
            ok: false,
            code: -1,
            timedOut,
            cancelled,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: `${Buffer.concat(errChunks).toString('utf8')}\n${timedOut ? `Timed out after ${timeoutMs}ms` : 'Cancelled'}`.trim(),
          });
        }, POST_KILL_GRACE_MS);
        postKillTimer.unref?.();
      }
    };

    const onAbort = () => {
      cancelled = true;
      initiateTermination();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      initiateTermination();
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      if (outLen >= MAX_CAPTURE_BYTES) return;
      const slice = d.subarray(0, MAX_CAPTURE_BYTES - outLen);
      outChunks.push(slice);
      outLen += slice.length;
    });
    child.stderr?.on('data', (d) => {
      if (errLen >= MAX_CAPTURE_BYTES) return;
      const slice = d.subarray(0, MAX_CAPTURE_BYTES - errLen);
      errChunks.push(slice);
      errLen += slice.length;
    });
    child.on('error', (err) => {
      finish({ ok: false, code: -1, timedOut, cancelled, stdout: '', stderr: err.message });
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (cancelled) {
        finish({ ok: false, code: -1, timedOut: false, cancelled: true, stdout, stderr: `${stderr}\nCancelled`.trim() });
        return;
      }
      if (timedOut) {
        finish({
          ok: false,
          code: -1,
          timedOut: true,
          cancelled: false,
          stdout,
          stderr: `${stderr}\nTimed out after ${timeoutMs}ms`.trim(),
        });
        return;
      }
      finish({
        ok: code === 0,
        code: typeof code === 'number' ? code : -1,
        timedOut: false,
        cancelled: false,
        stdout,
        stderr,
      });
    });
  });
}

async function runHmStatus(hmBin, env, signal = null) {
  const res = await runNodeCapture(hmBin, ['status', '--fresh', '--no-desktop', '--json'], env, {
    timeoutMs: 90_000,
    signal,
  });
  if (res.cancelled) {
    throw new Error('Cancelled by user during hm status.');
  }
  if (!res.ok) {
    throw new Error(`hm status --fresh --no-desktop --json failed (exit ${res.code}): ${res.stderr || res.stdout}`);
  }
  return parseHmStatusJson(res.stdout);
}

/**
 * Resolve invocation for probing an active executable's `--version`, including Windows `.ps1` shims
 * via trusted absolute PowerShell executables (`shell: false`).
 */
export function resolveLiveProbeCommand(activePath, env = process.env, platform = process.platform) {
  if (!activePath || typeof activePath !== 'string') return null;
  if (platform === 'win32' && path.win32.extname(activePath).toLowerCase() === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh', { env, platform });
    let psExe = null;
    if (
      resolvedPwsh &&
      !resolvedPwsh.blockedCwdShadow &&
      !resolvedPwsh.isBatch &&
      typeof resolvedPwsh.path === 'string' &&
      path.win32.isAbsolute(resolvedPwsh.path)
    ) {
      psExe = resolvedPwsh.path;
    } else {
      psExe = resolveWindowsPowerShellExe({ env });
    }
    if (!psExe) return null;
    return {
      cmd: psExe,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', activePath, '--version'],
    };
  }
  return { cmd: activePath, args: ['--version'] };
}

/**
 * Collect completed streaming lines per stream, honoring `meta.replace` so split chunks
 * never leave truncated version fragments ahead of completed lines.
 */
export function createStreamingLineCollector() {
  const outLines = [];
  const errLines = [];
  let skipNextCommandBanner = true;

  const onLine = (line, isErr = false, meta = {}) => {
    if (!isErr && skipNextCommandBanner && line.startsWith('$ ')) {
      skipNextCommandBanner = false;
      return;
    }
    const target = isErr ? errLines : outLines;
    if (meta?.replace && target.length > 0) {
      target[target.length - 1] = line;
    } else {
      target.push(line);
    }
  };

  const getCombinedText = () => [...outLines, ...errLines].join('\n').trim();
  return { onLine, getCombinedText };
}

async function probeExecutableVersion(activePath, env, { timeoutMs = 15_000, signal = null } = {}) {
  const spec = resolveLiveProbeCommand(activePath, env);
  if (!spec) return { ok: false, cancelled: false, version: null, output: '' };
  const collector = createStreamingLineCollector();
  const res = await runStreamingCommand(spec.cmd, spec.args, {
    env,
    signal: makeDeadlineSignal(signal, timeoutMs),
    onLine: collector.onLine,
  });
  const combined = collector.getCombinedText();
  if (signal?.aborted) {
    return { ok: false, cancelled: true, version: null, output: combined };
  }
  if (!res.ok) {
    return { ok: false, cancelled: false, version: null, output: combined };
  }
  const ver = extractSemver(combined);
  return { ok: Boolean(ver), cancelled: false, version: ver, output: combined };
}

async function runNpmInstallPinned(pkgName, version, env, signal = null) {
  if (!SAFE_NPM_PKG_RE.test(pkgName) || !SAFE_SEMVER_RE.test(version)) {
    throw new Error(`Refused unsafe npm install target: ${pkgName}@${version}`);
  }
  const logLines = [];
  const res = await runStreamingCommand('npm', ['install', '-g', '--no-audit', '--no-fund', `${pkgName}@${version}`], {
    env,
    signal: makeDeadlineSignal(signal, NPM_ACTION_TIMEOUT_MS),
    onLine: (line) => {
      logLines.push(line);
      process.stdout.write(`  [npm] ${line}\n`);
    },
  });
  if (signal?.aborted) {
    throw new Error(`Cancelled during npm install -g ${pkgName}@${version}.`);
  }
  if (!res.ok) {
    const why = res.cancelled ? `timed out after ${NPM_ACTION_TIMEOUT_MS}ms` : `exit ${res.code}`;
    throw new Error(`npm install -g ${pkgName}@${version} failed (${why}): ${logLines.slice(-8).join(' | ')}`);
  }
}

async function runGoInstallPinned(goModule, version, env, signal = null) {
  if (!SAFE_GO_MODULE_RE.test(goModule) || !SAFE_SEMVER_RE.test(version)) {
    throw new Error(`Refused unsafe go install target: ${goModule}@v${version}`);
  }
  const target = `${goModule}@v${version}`;
  const logLines = [];
  const res = await runStreamingCommand('go', ['install', target], {
    env,
    signal: makeDeadlineSignal(signal, NPM_ACTION_TIMEOUT_MS),
    onLine: (line) => {
      logLines.push(line);
      process.stdout.write(`  [go] ${line}\n`);
    },
  });
  if (signal?.aborted) {
    throw new Error(`Cancelled during go install ${target}.`);
  }
  if (!res.ok) {
    const why = res.cancelled ? `timed out after ${NPM_ACTION_TIMEOUT_MS}ms` : `exit ${res.code}`;
    throw new Error(`go install ${target} failed (${why}): ${logLines.slice(-8).join(' | ')}`);
  }
}

export function isLiveExecutionAuthorized(opts = {}, env = process.env) {
  if (opts.allowLive === true) return true;
  if (String(env?.HM_E2E_ALLOW_LIVE || '') === '1') return true;
  return false;
}

export async function runLiveSmoke(opts = {}) {
  const platform = opts.platform || process.platform;
  const hmBin = opts.hmBin || DEFAULT_HM_BIN;
  const dryRun = Boolean(opts.dryRun);
  const offline = Boolean(opts.offline);
  const baseEnv = opts.env || process.env;
  if (offline && !dryRun) {
    throw new Error('Option `offline` can only be used together with `dryRun`.');
  }
  if (!dryRun && !isLiveExecutionAuthorized(opts, baseEnv)) {
    throw new Error(
      'Refusing to mutate the global npm prefix without explicit opt-in. Pass `--allow-live` (or set HM_E2E_ALLOW_LIVE=1) to confirm live installs, or pass `--dry-run` to preview.'
    );
  }

  const plan = selectPlatformSmokeTargets(platform, { onlyIds: opts.onlyIds });
  const liveTargets = [...plan.liveHarnesses, ...plan.liveUtilities];
  if (!dryRun && liveTargets.length === 0) {
    throw new Error(
      'No live upgrade targets selected for this platform/filter; refusing to report a passing live run with zero executed upgrades.'
    );
  }

  // Resolve downlevel versions for all live targets before mutating the runner.
  const resolvedPlans = [];
  for (const spec of liveTargets) {
    if (dryRun && offline) {
      resolvedPlans.push({ spec, downlevel: 'planned', latest: 'latest' });
      continue;
    }
    if (spec.installer === 'go' && spec.goModule) {
      const { latestVersion, listText } = await fetchGoModuleVersions(spec.goModule);
      const pick = resolveDownlevelGoVersion(listText, { latestVersion, stepsBack: spec.stepsBack });
      if (!pick) {
        throw new Error(`Could not resolve a downlevel stable Go module version for ${spec.goModule}.`);
      }
      resolvedPlans.push({ spec, downlevel: pick.target, latest: pick.latest });
      continue;
    }
    const packument = await fetchNpmPackument(spec.npmPkg);
    const pick = resolveDownlevelNpmVersion(packument, { stepsBack: spec.stepsBack });
    if (!pick) {
      throw new Error(`Could not resolve a Node-compatible downlevel stable npm version for ${spec.npmPkg}.`);
    }
    resolvedPlans.push({ spec, downlevel: pick.target, latest: pick.latest });
  }

  const rows = [];
  for (const skipped of [...plan.skippedHarnesses, ...plan.skippedUtilities]) {
    rows.push({
      kind: skipped.kind,
      id: skipped.id,
      status: 'SKIP',
      beforeVersion: null,
      afterVersion: null,
      note: skipped.skipReason,
    });
  }

  if (dryRun) {
    const planRows = resolvedPlans.map((item) => ({
      kind: item.spec.kind,
      id: item.spec.id,
      status: 'PLAN',
      beforeVersion: item.downlevel,
      afterVersion: item.latest,
      note:
        item.spec.installer === 'go'
          ? `go:${item.spec.goModule} (hm utility updateAction)`
          : `npm:${item.spec.npmPkg} (${item.spec.kind === 'harness' ? `hm update ${item.spec.id}` : 'hm utility updateAction'})`,
    }));
    return {
      ok: true,
      dryRun: true,
      platform,
      nodeVersion: process.versions.node,
      rows: [...planRows, ...rows],
      plannedCount: resolvedPlans.length,
      passedCount: 0,
      failedCount: 0,
      skippedCount: plan.skippedHarnesses.length + plan.skippedUtilities.length,
    };
  }

  const tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-e2e-upgrade-'));
  const runAbort = new AbortController();
  const onTerminateSignal = () => {
    if (!runAbort.signal.aborted) {
      runAbort.abort();
    }
  };
  process.on('SIGINT', onTerminateSignal);
  process.on('SIGTERM', onTerminateSignal);

  try {
    const env = buildSmokeEnv(tmpConfigDir, baseEnv, platform);

    // 1. Install pinned downlevel versions of every live harness and utility.
    for (const item of resolvedPlans) {
      if (runAbort.signal.aborted) throw new Error('Cancelled before completing downlevel installs.');
      if (item.spec.installer === 'go' && item.spec.goModule) {
        console.log(`\n==> Installing downlevel ${item.spec.kind} ${item.spec.id}: ${item.spec.goModule}@v${item.downlevel} (latest: ${item.latest})`);
        await runGoInstallPinned(item.spec.goModule, item.downlevel, env, runAbort.signal);
      } else {
        console.log(`\n==> Installing downlevel ${item.spec.kind} ${item.spec.id}: ${item.spec.npmPkg}@${item.downlevel} (latest: ${item.latest})`);
        await runNpmInstallPinned(item.spec.npmPkg, item.downlevel, env, runAbort.signal);
      }
    }

    // 2. Capture and strictly validate pre-upgrade state BEFORE running any updater.
    if (runAbort.signal.aborted) throw new Error('Cancelled before preflight scan.');
    console.log('\n==> Scanning pre-upgrade state via `hm status --fresh --no-desktop --json`');
    const beforeStatus = await runHmStatus(hmBin, env, runAbort.signal);

    const detectedBefore = new Map();
    for (const item of resolvedPlans) {
      const { spec } = item;
      const entry =
        spec.kind === 'harness'
          ? beforeStatus.harnessesById.get(spec.id)
          : beforeStatus.utilitiesById.get(spec.id);
      const preflight = validatePreflightTarget(entry, spec, item.downlevel);
      if (!preflight.ok) {
        throw new Error(preflight.reason);
      }
      if (!fs.existsSync(entry.activePath)) {
        throw new Error(`Preflight activePath does not exist on disk for "${spec.id}": ${entry.activePath}`);
      }
      detectedBefore.set(spec.id, { entry, beforeVer: preflight.version });
      console.log(`  detected ${spec.id}: v${preflight.version} (source=${entry.source}, action="${entry.updateAction.label}")`);
    }

    // 3. Run REAL `hm` upgrades (hm CLI `update <id>` for harnesses; hm's `updateAction` via `src/updater.js` for utilities).
    const upgradeFailures = new Map();
    for (const item of resolvedPlans) {
      if (runAbort.signal.aborted) {
        throw new Error('Cancelled by user; stopping upgrade loop.');
      }
      const { spec } = item;
      const before = detectedBefore.get(spec.id);
      if (spec.kind === 'harness') {
        console.log(`\n==> Upgrading harness "${spec.id}" via \`node bin/hm.js update ${spec.id}\``);
        const res = await runNodeCapture(hmBin, ['update', spec.id], env, {
          timeoutMs: NPM_ACTION_TIMEOUT_MS,
          signal: runAbort.signal,
        });
        if (res.stdout.trim()) process.stdout.write(`${res.stdout.trim()}\n`);
        if (res.stderr.trim()) process.stderr.write(`${res.stderr.trim()}\n`);
        if (res.cancelled || runAbort.signal.aborted) {
          throw new Error(`Cancelled during hm update ${spec.id}; aborting remaining upgrades.`);
        }
        if (!res.ok) {
          upgradeFailures.set(
            spec.id,
            res.timedOut ? `hm update ${spec.id} timed out after ${NPM_ACTION_TIMEOUT_MS}ms` : `hm update ${spec.id} exited with code ${res.code}`
          );
        }
      } else {
        const action = before.entry.updateAction;
        console.log(`\n==> Upgrading utility "${spec.id}" via hm updateAction: ${action.label}`);
        const res = await runStreamingCommand(action.cmd, action.args, {
          cwd: action.cwd,
          env,
          signal: makeDeadlineSignal(runAbort.signal, NPM_ACTION_TIMEOUT_MS),
          onLine: (line) => process.stdout.write(`  [hm-util] ${line}\n`),
        });
        if (runAbort.signal.aborted) {
          throw new Error(`Cancelled during utility update "${spec.id}"; aborting remaining upgrades.`);
        }
        if (!res.ok) {
          upgradeFailures.set(
            spec.id,
            res.cancelled
              ? `utility updateAction "${action.label}" timed out after ${NPM_ACTION_TIMEOUT_MS}ms`
              : `utility updateAction "${action.label}" exited with code ${res.code}`
          );
        }
      }
    }

    // 4. Re-scan via `hm status --fresh --no-desktop --json` using the SAME HM_CONFIG_DIR
    //    AND directly verify each upgraded executable still belongs to the same install and runs `--version`.
    if (runAbort.signal.aborted) throw new Error('Cancelled before post-upgrade verification.');
    console.log('\n==> Scanning post-upgrade state via `hm status --fresh --no-desktop --json`');
    const afterStatus = await runHmStatus(hmBin, env, runAbort.signal);

    const liveRows = [];
    let passedCount = 0;
    let failedCount = 0;

    for (const item of resolvedPlans) {
      if (runAbort.signal.aborted) throw new Error('Cancelled during post-upgrade verification.');
      const { spec } = item;
      const before = detectedBefore.get(spec.id);
      const afterEntry =
        spec.kind === 'harness'
          ? afterStatus.harnessesById.get(spec.id)
          : afterStatus.utilitiesById.get(spec.id);
      const afterVer = afterEntry && afterEntry.installed
        ? (spec.kind === 'harness' ? afterEntry.installedVersion : afterEntry.version)
        : null;

      if (upgradeFailures.has(spec.id)) {
        failedCount++;
        liveRows.push({
          kind: spec.kind,
          id: spec.id,
          status: 'FAIL',
          beforeVersion: before.beforeVer,
          afterVersion: afterVer,
          note: upgradeFailures.get(spec.id),
        });
        continue;
      }

      const postCheck = validatePostUpgradeTarget(afterEntry, before.entry, spec, platform);
      if (!postCheck.ok) {
        failedCount++;
        liveRows.push({
          kind: spec.kind,
          id: spec.id,
          status: 'FAIL',
          beforeVersion: before.beforeVer,
          afterVersion: afterVer,
          note: postCheck.reason,
        });
        continue;
      }

      const liveProbe = await probeExecutableVersion(afterEntry.activePath, env, { signal: runAbort.signal });
      if (liveProbe.cancelled || runAbort.signal.aborted) {
        throw new Error(`Cancelled during post-upgrade executable probe for "${spec.id}".`);
      }

      const verdict = evaluateUpgradeResult({
        id: spec.id,
        kind: spec.kind,
        beforeVersion: before.beforeVer,
        afterVersion: afterVer,
        expectedDownlevel: item.downlevel,
        expectedLatest: item.latest,
        liveProbeVersion: liveProbe.ok ? liveProbe.version : null,
      });

      if (verdict.ok) {
        passedCount++;
        liveRows.push({
          kind: spec.kind,
          id: spec.id,
          status: 'PASS',
          beforeVersion: verdict.beforeVersion,
          afterVersion: verdict.afterVersion,
          note: `${before.entry.updateAction.label}`,
        });
      } else {
        failedCount++;
        liveRows.push({
          kind: spec.kind,
          id: spec.id,
          status: 'FAIL',
          beforeVersion: verdict.beforeVersion,
          afterVersion: verdict.afterVersion,
          note: verdict.reason,
        });
      }
    }

    return {
      ok: failedCount === 0,
      dryRun: false,
      platform,
      nodeVersion: process.versions.node,
      rows: [...liveRows, ...rows],
      plannedCount: 0,
      passedCount,
      failedCount,
      skippedCount: plan.skippedHarnesses.length + plan.skippedUtilities.length,
    };
  } finally {
    process.off('SIGINT', onTerminateSignal);
    process.off('SIGTERM', onTerminateSignal);
    try {
      fs.rmSync(tmpConfigDir, { recursive: true, force: true });
    } catch {}
  }
}

function appendStepSummaryIfPresent(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (typeof summaryPath !== 'string' || !summaryPath.trim()) return;
  let fd = null;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(summaryPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return;
    fs.writeSync(fd, `${markdown}\n\n`, undefined, 'utf8');
  } catch {
    // Best-effort step summary write only.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function canonicalPath(filePath) {
  if (!filePath) return '';
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[e2e-upgrade-smoke] ${err.message}`);
    process.exit(2);
  }

  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/e2e-upgrade-smoke.mjs [--dry-run] [--offline] [--allow-live] [--only id1,id2] [--hm-bin path]',
        '',
        'Installs pinned downlevel versions of representative harnesses and utilities,',
        'verifies hm status --json detection, runs real hm upgrades, and asserts',
        'post-upgrade version advancement and live executable health.',
        '',
        'Safety: live global installs require explicit `--allow-live` (or HM_E2E_ALLOW_LIVE=1).',
      ].join('\n')
    );
    return;
  }

  const report = await runLiveSmoke(opts);
  console.log(`\n${formatSmokeSummaryText(report)}\n`);
  appendStepSummaryIfPresent(formatSmokeSummaryMarkdown(report));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  canonicalPath(process.argv[1]) === canonicalPath(__filename);

if (isMain) {
  main().catch((err) => {
    console.error(`[e2e-upgrade-smoke] Fatal error: ${err?.message || err}`);
    process.exit(1);
  });
}
