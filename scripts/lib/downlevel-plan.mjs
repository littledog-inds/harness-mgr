// Pure planning for the Fuzz Monkey downlevel QA runner (#680): which harnesses and ecosystem items start
// at an outdated version, which package managers the host has, which skills carry multi-copy version
// drift, and a seeded walk of update and management commands. The plan depends on the seed, the
// platform, and the catalog alone, so a seed replays the same plan on the same platform.

import crypto from 'node:crypto';

import { SHIM_FAULTS, canonicalJson } from './fuzz-monkey-plan.mjs';
import { createStreams } from './rng.mjs';

export const DOWNLEVEL_SCHEMA_VERSION = 1;
export const PLAN_KIND = 'hm-downlevel-plan';
export const DEFAULT_STEPS = 10;
export const MAX_STEPS = 60;
// Every fake install and self-update lands on this version; every seeded version is older.
export const TARGET_VERSION = '9.8.7';
// One sub-stream per dimension: adding a dimension never perturbs an existing seed.
export const DIMENSIONS = Object.freeze(['env', 'runtime', 'harness', 'items', 'skills', 'mode', 'walk']);
// The harnesses #680 names first; the rest of the catalog's CLI harnesses are a smaller tail.
export const HARNESS_POOL = Object.freeze(['claude', 'codex', 'opencode', 'hermes', 'gemini', 'cursor', 'pi']);
export const HARNESS_TAIL = Object.freeze(['amp', 'aider', 'goose', 'herdr', 'copilot', 'crush', 'kilocode', 'cline', 'grok']);
export const ECO_KINDS = Object.freeze(['utility', 'mcp', 'lsp']);
export const UPDATE_MODES = Object.freeze(['batch', 'single', 'mixed']);
export const WALK_ACTIONS = Object.freeze([
  'update-all',
  'update-one',
  'reinstall',
  'status',
  'discover',
  'doctor',
  'fix',
  'sync',
  'install',
  'uninstall',
  'backup',
  'undo',
]);
// Mutating commands are weighted up so most walks change something worth checking.
const FILLER = Object.freeze([
  ['status', 2],
  ['discover', 2],
  ['doctor', 2],
  ['fix', 1],
  ['sync', 2],
  ['install', 2],
  ['uninstall', 1],
  ['backup', 1],
  ['undo', 1],
  ['reinstall', 2],
]);
// Skill scopes (relative to HOME) a drifted copy can live in.
export const SKILL_SCOPES = Object.freeze(['.agents/skills', '.claude/skills', '.codex/skills', '.gemini/antigravity/skills']);

// Package managers the host may have. `npm`/`npx` ship with Node, and `bash`/`curl` stay shimmed so
// a missing shim never lets a real installer run, so those are on every profile. Bare-Linux distro
// profiles (`apt-only`, `dnf-only`, `yum-only`, `zypper-only`, `pacman-only`, `apk-only`) carry their
// fake native distro package-manager shim (zero `brew`, zero `go`) so native routes and prerequisite
// plans are exercised end-to-end (#639, #723).
const BASE_PMS = Object.freeze(['npm', 'npx', 'bash', 'curl']);
export const FOREIGN_RUNTIME_PROFILES = Object.freeze(['none', 'node-tarball', 'nvm', 'asdf', 'pipx', 'core-runtimes']);
export const PM_PROFILES = Object.freeze({
  'apt-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'apt-get'], nativePm: 'apt-get' }),
  'dnf-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'dnf'], nativePm: 'dnf' }),
  'yum-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'yum'], nativePm: 'yum' }),
  'zypper-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'zypper'], nativePm: 'zypper' }),
  'pacman-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'pacman'], nativePm: 'pacman' }),
  'apk-only': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'uv', 'pipx', 'apk'], nativePm: 'apk' }),
  'linuxbrew': Object.freeze({ platforms: ['linux'], pms: [...BASE_PMS, 'brew', 'uv', 'pipx', 'cargo', 'rustup', 'go'] }),
  'brew': Object.freeze({ platforms: ['darwin'], pms: [...BASE_PMS, 'brew', 'uv', 'cargo', 'rustup', 'go'] }),
  'winget-only': Object.freeze({ platforms: ['win32'], pms: [...BASE_PMS, 'winget'] }),
  'winget-dev': Object.freeze({ platforms: ['win32'], pms: [...BASE_PMS, 'winget', 'uv', 'pipx', 'cargo', 'rustup', 'go'] }),
  'npm-only': Object.freeze({ platforms: ['linux', 'darwin', 'win32'], pms: [...BASE_PMS] }),
  'polyglot': Object.freeze({ platforms: ['linux', 'darwin', 'win32'], pms: [...BASE_PMS, 'uv', 'pipx', 'cargo', 'rustup', 'go'] }),
});

/** The profiles a platform can draw. */
export function profilesFor(platform) {
  const p = platform === 'win32' || platform === 'darwin' ? platform : 'linux';
  return Object.keys(PM_PROFILES).filter((k) => PM_PROFILES[k].platforms.includes(p));
}

/**
 * A random version strictly older than TARGET_VERSION.
 *
 * @param {{ int: (a: number, b: number) => number, chance: (p: number) => boolean }} rng
 */
export function downlevelVersion(rng) {
  const [tMaj] = TARGET_VERSION.split('.').map(Number);
  const major = rng.int(0, tMaj - 1);
  // A few seeds use a one-patch-behind version: the smallest possible gap.
  if (rng.chance(0.1)) return TARGET_VERSION.replace(/\d+$/, (n) => String(Math.max(0, Number(n) - 1)));
  return `${major}.${rng.int(0, 20)}.${rng.int(0, 30)}`;
}

/**
 * The item pools the planner draws from.
 *
 * @param {any[]} harnessCatalog `HARNESS_CATALOG`
 * @param {{ utilities?: any[], mcpServers?: any[], lsps?: any[], mcps?: any[] }} registry `catalog/registry.json`
 */
export function poolsFromSources(harnessCatalog, registry) {
  const known = new Set((harnessCatalog || []).map((h) => String(h.id)));
  const ids = (list) => (Array.isArray(list) ? list : []).map((x) => String(x?.id || '')).filter((id) => /^[\w.-]{1,80}$/.test(id)).sort();
  return {
    harness: [...HARNESS_POOL, ...HARNESS_TAIL].filter((id) => known.has(id)),
    utility: ids(registry?.utilities).filter((id) => id.startsWith('util-')),
    mcp: ids(registry?.mcpServers || registry?.mcps).filter((id) => id.startsWith('mcp-')),
    lsp: ids(registry?.lsps).filter((id) => id.startsWith('lsp-')),
  };
}

/** Pick `n` distinct entries. */
function sample(rng, list, n) {
  return rng.shuffle(list).slice(0, Math.max(0, Math.min(n, list.length)));
}

/**
 * Build the plan for one seed.
 *
 * @param {{ seed: number, platform?: string, steps?: number, pools: ReturnType<typeof poolsFromSources>, profile?: string | null, hmVersion?: string }} opts
 */
export function buildDownlevelPlan({ seed, platform = process.platform, steps = DEFAULT_STEPS, pools, profile = null, runtimeProfile = null, hmVersion = '' }) {
  const rng = createStreams(seed, DIMENSIONS);
  const choices = profilesFor(platform);
  if (profile && !choices.includes(profile)) throw new Error(`profile ${profile} is not available on ${platform}`);
  if (runtimeProfile && !FOREIGN_RUNTIME_PROFILES.includes(runtimeProfile)) {
    throw new Error(`runtimeProfile ${runtimeProfile} is unknown`);
  }
  // The draw happens even with an override, so `--profile` never shifts the other env choices.
  const drawn = rng.env.pick(choices);
  const drawnRuntime = rng.runtime.pick(FOREIGN_RUNTIME_PROFILES);
  const env = {
    profile: profile || drawn,
    runtimeProfile: runtimeProfile || drawnRuntime,
    sandboxPath: rng.env.pick(['plain', 'spaces', 'unicode']),
    npmPrefix: rng.env.pick(['default', 'custom']),
    codexHome: rng.env.pick(['default', 'custom']),
    xdg: rng.env.pick(['default', 'custom']),
    lang: rng.env.pick(['utf8', 'C']),
    color: rng.env.pick(['NO_COLOR', 'FORCE_COLOR=0']),
  };

  // Mostly the named pool, sometimes one from the tail.
  const head = pools.harness.filter((id) => HARNESS_POOL.includes(id));
  const tail = pools.harness.filter((id) => !HARNESS_POOL.includes(id));
  const picked = sample(rng.harness, head, rng.harness.int(2, Math.min(5, head.length)));
  if (tail.length && rng.harness.chance(0.4)) picked.push(rng.harness.pick(tail));
  const harnesses = picked.map((id) => ({ id, from: downlevelVersion(rng.harness) }));

  const items = [];
  for (const kind of ECO_KINDS) {
    for (const id of sample(rng.items, pools[kind] || [], rng.items.int(0, 2))) items.push({ id, kind, from: downlevelVersion(rng.items) });
  }
  // Items the walk may install fresh: never one already seeded.
  const seededIds = new Set(items.map((i) => i.id));
  const fresh = ECO_KINDS.flatMap((k) => (pools[k] || []).filter((id) => !seededIds.has(id)));
  const installPool = sample(rng.items, fresh, 3);

  const skills = [];
  for (let n = 0, count = rng.skills.int(0, 2); n < count; n++) {
    const scopes = sample(rng.skills, SKILL_SCOPES, rng.skills.int(2, 3));
    const copies = scopes.map((scope) => ({ scope, version: `${rng.skills.int(1, 4)}.${rng.skills.int(0, 9)}.${rng.skills.int(0, 9)}` }));
    // Drift means at least two different versions.
    if (new Set(copies.map((c) => c.version)).size === 1) copies[0].version = `${Number(copies[0].version.split('.')[0]) + 1}.0.0`;
    skills.push({ name: `fuzz-monkey-drift-${seed % 1000}-${n}`, copies });
  }

  const updateMode = rng.mode.pick(UPDATE_MODES);
  const walk = buildWalk(rng.walk, { steps, updateMode, harnesses, items, installPool });
  return {
    kind: PLAN_KIND,
    schema: DOWNLEVEL_SCHEMA_VERSION,
    seed,
    platform,
    hmVersion,
    target: TARGET_VERSION,
    env,
    harnesses,
    items,
    skills,
    updateMode,
    walk,
  };
}

/**
 * The walk: update steps in the seed's mode, interleaved with random management commands. Batch mode
 * updates with `hm update --all`; single mode updates every seeded harness with `hm update <id>` in a
 * shuffled order; mixed does both. Every walk has at least one update; walks of two or more steps
 * end with a `status`.
 */
export function buildWalk(rng, { steps, updateMode, harnesses, items, installPool }) {
  const n = Math.max(1, Math.min(MAX_STEPS, Math.trunc(steps)));
  /** @type {{ action: string, item?: string }[]} */
  const updates = [];
  if (updateMode !== 'single') updates.push({ action: 'update-all' });
  if (updateMode !== 'batch') for (const h of rng.shuffle(harnesses)) updates.push({ action: 'update-one', item: h.id });
  if (updates.length === 0) updates.push({ action: 'update-all' });
  for (const it of rng.shuffle(items)) updates.push({ action: 'reinstall', item: it.id });

  const weighted = FILLER.flatMap(([a, w]) => Array(w).fill(a));
  /** @type {{ action: string, item?: string }[]} */
  const walk = [];
  let u = 0;
  // Spread the update steps through the walk; fill the gaps with random commands.
  for (let i = 0; i < n - 1; i++) {
    const remaining = n - 1 - i;
    const updatesLeft = updates.length - u;
    if (updatesLeft > 0 && (updatesLeft >= remaining || rng.chance(0.45))) {
      walk.push(updates[u++]);
      continue;
    }
    const action = rng.pick(weighted);
    if (action === 'install') {
      if (installPool.length) walk.push({ action, item: rng.pick(installPool) });
      else walk.push({ action: 'discover' });
    } else if (action === 'uninstall' || action === 'reinstall') {
      const pool = [...items.map((i) => i.id), ...installPool];
      if (pool.length) walk.push({ action, item: rng.pick(pool) });
      else walk.push({ action: 'status' });
    } else {
      walk.push({ action });
    }
  }
  if (u === 0) {
    // A one-step walk is just the update; longer walks always have one before the final status.
    if (walk.length === 0) return [{ i: 0, ...updates[0] }];
    walk[rng.int(0, walk.length - 1)] = updates[0];
  }
  walk.push({ action: 'status' });
  return walk.map((s, i) => ({ i, ...s }));
}

/** Stable hash of a plan (its `hash` field excluded). */
export function planHash(plan) {
  const { hash: _ignored, ...rest } = plan || {};
  return crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

/**
 * Validate a plan read from a replay tape: known actions, safe ids, a known profile.
 *
 * @param {any} raw
 */
export function validatePlan(raw) {
  const plan = raw?.kind === 'hm-downlevel-tape' ? raw.plan : raw;
  if (!plan || plan.kind !== PLAN_KIND || plan.schema !== DOWNLEVEL_SCHEMA_VERSION) throw new Error('not a downlevel plan or tape (schema mismatch)');
  if (!Array.isArray(plan.walk) || !Array.isArray(plan.harnesses) || !Array.isArray(plan.items) || !plan.env) throw new Error('plan is missing fields');
  // The seed names an output folder (seed-<n>): an integer only, never a path.
  if (!Number.isInteger(plan.seed) || plan.seed < 0 || plan.seed > 0xffffffff) throw new Error('plan has a bad seed');
  if (plan.target !== TARGET_VERSION) throw new Error(`plan targets ${String(plan.target).slice(0, 20)}, not ${TARGET_VERSION}`);
  if (!Object.hasOwn(PM_PROFILES, String(plan.env.profile))) throw new Error('plan has an unknown package-manager profile');
  if (plan.env.runtimeProfile !== undefined && !FOREIGN_RUNTIME_PROFILES.includes(String(plan.env.runtimeProfile))) {
    throw new Error('plan has an unknown runtime profile');
  }
  const safeId = (id) => typeof id === 'string' && /^[a-z0-9][\w.-]{0,79}$/i.test(id);
  const semver = (v) => /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(v));
  for (const h of plan.harnesses) if (!safeId(h?.id) || !semver(h?.from)) throw new Error('plan has a bad harness entry');
  for (const it of plan.items) if (!safeId(it?.id) || !ECO_KINDS.includes(it?.kind) || !semver(it?.from)) throw new Error('plan has a bad item entry');
  for (const sk of plan.skills || []) {
    if (!/^(?:fuzz-monkey|chaos)-drift-[\d-]{1,20}$/.test(String(sk?.name))) throw new Error('plan has a bad skill name');
    for (const c of sk.copies || []) if (!SKILL_SCOPES.includes(c?.scope) || !semver(c?.version)) throw new Error('plan has a bad skill copy');
  }
  for (const [id, fault] of Object.entries(plan.faults || {})) if (!safeId(id) || !SHIM_FAULTS.includes(fault)) throw new Error('plan has a bad shim fault');
  for (const step of plan.walk) {
    if (!WALK_ACTIONS.includes(step?.action)) throw new Error('plan has an unknown action');
    const needsItem = ['update-one', 'install', 'reinstall', 'uninstall'].includes(step.action);
    if ((needsItem || step.item !== undefined) && !safeId(step.item)) throw new Error('plan has a bad item id');
  }
  return { ...plan, walk: plan.walk.slice(0, MAX_STEPS).map((step, i) => ({ ...step, i })) };
}
